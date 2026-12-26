import type { Dateispeicher } from "@speicherstadt/gobd-kern/dateispeicher";
import { and, desc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { Deletion, ListedDeletion } from "../../shared/api/documents.ts";
import { lockAuditLog, type Transaction, withActor } from "../db/actor.ts";
import type { Database } from "../db/client.ts";
import { classificationsTable, deletionsTable, documentsTable, pendingRemovalsTable } from "../db/schema.ts";
import { hashSperren } from "../speicher/file-locks.ts";

export type Loeschung = Deletion;

/** Fehler, den der Trigger belegt_loeschung_pruefen meldet (check_violation): als 409 mit seiner Meldung an den Nutzer */
export function regelVerletzt(err: unknown): string | null {
  const e = err as { code?: string; message?: string; cause?: { code?: string; message?: string } };
  const quelle = e?.code ? e : e?.cause;
  return quelle?.code === "23514" ? (quelle.message ?? "Nicht erlaubt") : null;
}

/**
 * Beantragt die Löschung; frei Abgelegtes löscht dieselbe Person sofort (keine Pflicht, keine zweite Person nötig).
 * War das Dokument je anders eingeordnet, bestätigt eine zweite Person, wie es der Trigger verlangt.
 */
export async function beantragen(
  db: Database,
  speicher: Dateispeicher,
  dokumentId: string,
  akteur: string,
): Promise<Loeschung> {
  const arten = await db
    .select({ art: classificationsTable.art })
    .from(classificationsTable)
    .where(eq(classificationsTable.dokumentId, dokumentId));
  const frei = arten.length > 0 && arten.every((e) => e.art === "frei");
  const { neu, sha256 } = await withActor(db, akteur, async (tx) => {
    const datei = frei ? await dateiSperren(tx, eq(documentsTable.id, dokumentId)) : null;
    const [zeile] = await tx
      .insert(deletionsTable)
      .values({
        dokumentId,
        beantragtVon: akteur,
        ...(frei ? { bestaetigtVon: akteur, bestaetigtAm: new Date() } : {}),
      })
      .returning();
    if (datei) await dateiVormerken(tx, datei);
    return { neu: zeile!, sha256: datei };
  });
  if (sha256) await dateiEntfernen(db, speicher, sha256);
  return neu;
}

/** Bestätigt einen offenen Antrag; der Trigger lehnt ab, wenn dieselbe Person bestätigt oder die Lage sich geändert hat */
export async function bestaetigen(
  db: Database,
  speicher: Dateispeicher,
  id: string,
  akteur: string,
): Promise<Loeschung | null> {
  const offen = and(eq(deletionsTable.id, id), isNull(deletionsTable.bestaetigtAm));
  const { l, sha256 } = await withActor(db, akteur, async (tx) => {
    const datei = await dateiSperren(
      tx,
      inArray(documentsTable.id, tx.select({ id: deletionsTable.dokumentId }).from(deletionsTable).where(offen)),
    );
    // Vor der Zeile des Antrags, wie beim Zurückziehen: Wer sie hielte und auf die Kette wartete, stünde im Kreis
    await lockAuditLog(tx);
    const [zeile] = await tx
      .update(deletionsTable)
      .set({ bestaetigtVon: akteur, bestaetigtAm: new Date() })
      .where(offen)
      .returning();
    if (zeile && datei) await dateiVormerken(tx, datei);
    return { l: zeile, sha256: datei };
  });
  if (l && sha256) await dateiEntfernen(db, speicher, sha256);
  return l ?? null;
}

export async function zurueckziehen(db: Database, id: string, akteur: string): Promise<boolean> {
  const zeilen = await withActor(db, akteur, async (tx) => {
    await lockAuditLog(tx);
    return tx
      .delete(deletionsTable)
      .where(and(eq(deletionsTable.id, id), isNull(deletionsTable.bestaetigtAm)))
      .returning({ id: deletionsTable.id });
  });
  return zeilen.length > 0;
}

export async function fuerDokument(db: Database, dokumentId: string): Promise<Loeschung | null> {
  const [l] = await db.select().from(deletionsTable).where(eq(deletionsTable.dokumentId, dokumentId));
  return l ?? null;
}

export async function listen(db: Database): Promise<ListedDeletion[]> {
  return db
    .select({
      id: deletionsTable.id,
      dokumentId: deletionsTable.dokumentId,
      dateiname: documentsTable.dateiname,
      beantragtVon: deletionsTable.beantragtVon,
      beantragtAm: deletionsTable.beantragtAm,
      bestaetigtVon: deletionsTable.bestaetigtVon,
      bestaetigtAm: deletionsTable.bestaetigtAm,
    })
    .from(deletionsTable)
    .innerJoin(documentsTable, eq(documentsTable.id, deletionsTable.dokumentId))
    .orderBy(desc(deletionsTable.beantragtAm));
}

/** Sperrt die Datei des Dokuments, vor der Hash-Kette und der ersten Zeile (server/speicher/file-locks.ts) */
async function dateiSperren(tx: Transaction, dokument: SQL): Promise<string | null> {
  const [d] = await tx.select({ sha256: documentsTable.sha256 }).from(documentsTable).where(dokument);
  if (d) await hashSperren(tx, d.sha256);
  return d?.sha256 ?? null;
}

/**
 * Merkt in der Transaktion der Löschung vor, dass die Datei zu entfernen ist: So holt der Worker es nach, wenn der
 * Prozess danach endet
 */
const dateiVormerken = (tx: Transaction, sha256: string) =>
  tx.insert(pendingRemovalsTable).values({ sha256 }).onConflictDoNothing();

/**
 * Entfernt eine vorgemerkte Datei, außer ein nicht gelöschtes Dokument hat denselben Inhalt (gleicher Hash, eine Datei),
 * und streicht den Eintrag; true, wenn sie entfernt ist. Unter der Sperre des Hashs, damit keine Aufnahme dazwischen
 * auf die Datei zählt; die Hash-Kette bleibt frei. Hält jemand die Sperre lange, bleibt der Eintrag für später.
 */
async function vorgemerkteEntfernen(db: Database, speicher: Dateispeicher, sha256: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`set local lock_timeout = '30s'`);
    await hashSperren(tx, sha256);
    const [andere] = await tx.execute<{ n: string }>(sql`
      select count(*) as n from dokumente x
       where x.sha256 = ${sha256}
         and not exists (select 1 from loeschungen l where l.dokument_id = x.id and l.bestaetigt_am is not null)`);
    const gebraucht = Number(andere?.n ?? 0) > 0;
    if (!gebraucht) await speicher.entfernen(sha256);
    await tx.delete(pendingRemovalsTable).where(eq(pendingRemovalsTable.sha256, sha256));
    return !gebraucht;
  });
}

/**
 * Entfernt die Datei nach dem Commit der Löschung. Lehnt der Speicher ab (S3: noch gesperrt), bleibt die Datei bis zum
 * Ende der Sperre liegen, ohne dass die bestätigte Löschung scheitert, und der Worker versucht es wieder
 * (entfernenNachholen). Ausliefern tut Belegt sie ohnehin nicht mehr (410).
 */
async function dateiEntfernen(db: Database, speicher: Dateispeicher, sha256: string): Promise<void> {
  await vorgemerkteEntfernen(db, speicher, sha256).catch((err) =>
    console.error(`Datei ${sha256} nicht entfernt: ${err instanceof Error ? err.message : err}`),
  );
}

/**
 * Entfernt, was nach einer bestätigten Löschung noch im Speicher liegt, weil er es noch nicht durfte oder der Prozess
 * vorher endete. Kam derselbe Inhalt inzwischen als neues Dokument dazu, bleibt die Datei und der Eintrag entfällt.
 */
export async function entfernenNachholen(db: Database, speicher: Dateispeicher, { stapel = 100 } = {}) {
  const offen = await db
    .select({ sha256: pendingRemovalsTable.sha256 })
    .from(pendingRemovalsTable)
    .orderBy(pendingRemovalsTable.seit)
    .limit(stapel);
  const ergebnis = { entfernt: 0, fehler: null as string | null };
  for (const { sha256 } of offen) {
    try {
      if (await vorgemerkteEntfernen(db, speicher, sha256)) ergebnis.entfernt++;
    } catch (err) {
      ergebnis.fehler = err instanceof Error ? err.message : String(err);
      // Hinten anstellen, damit lange gesperrte Dateien den Stapel nicht für die übrigen belegen
      await db
        .update(pendingRemovalsTable)
        .set({ seit: new Date() })
        .where(eq(pendingRemovalsTable.sha256, sha256))
        .catch(() => {});
    }
  }
  return ergebnis;
}

/** Bedingung: Dokument ist nicht (bestätigt) gelöscht; d ist die Zeile aus dokumente */
export const nichtGeloescht = sql`not exists (select 1 from loeschungen l where l.dokument_id = d.id and l.bestaetigt_am is not null)`;
