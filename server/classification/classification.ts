import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Classification, Hold } from "../../shared/api/documents.ts";
import type { RetentionOverview, RetentionPreview } from "../../shared/api/operations.ts";
import { RETENTION_KINDS, type RetentionKind, retentionEnd, statutoryYears } from "../../shared/retention.ts";
import {
  CORRESPONDENT_REQUIRES_OWNER,
  changeWithinScope,
  type DocumentVisibility,
  ownerRequired,
} from "../access/document-visibility.ts";
import { type Transaction, withActor } from "../db/actor.ts";
import type { Database } from "../db/client.ts";
import { runWithoutJit } from "../db/run-without-jit.ts";
import { classificationsTable, holdsTable } from "../db/schema.ts";
import { extensionOver } from "./retention-extension.ts";
import { correspondentByName, listedCorrespondent, setCorrespondent } from "./set-correspondent.ts";

/** Die Arten mit gesetzlicher Frist (§ 147 Abs. 3 AO) */
const STATUTORY_KINDS: RetentionKind[] = RETENTION_KINDS.filter((art) => statutoryYears(art) !== null);

const DateInput = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const ClassificationInput = z.object({
  art: z.enum(RETENTION_KINDS),
  entstanden: DateInput,
  freiwilligBis: DateInput.optional(),
  titel: z.string().trim().max(300).optional(),
  korrespondent: z.string().trim().max(300).optional(),
});
export type ClassificationInput = z.infer<typeof ClassificationInput>;

/** Was die Fristvorschau braucht: dieselben Felder und Regeln wie die Einordnung */
export const RetentionPreviewInput = ClassificationInput.pick({ art: true, entstanden: true, freiwilligBis: true });
export type RetentionPreviewInput = z.infer<typeof RetentionPreviewInput>;

/**
 * Ordnet ein Dokument ein: Die Frist rechnet shared/retention.ts (§ 147 AO), gespeichert wird sie mit, damit sie
 * versiegelt ist und sich abfragen lässt. Eine neue Einordnung ersetzt die alte nicht, sie kommt dazu. Ein
 * Korrespondent kommt in die Liste (vorhandene Schreibweise ohne Groß- und Kleinschreibung, sonst neu) und wird dem
 * Dokument zugeordnet; die Einordnung hält seinen Namen fest, wie er beim Einordnen hieß. Ohne Korrespondent bleibt
 * die Zuordnung, wie sie ist.
 */
export function classify(
  db: Database,
  documentId: string,
  input: ClassificationInput,
  actor: string,
  /** Die Sicht eines Mitarbeiters: Läge das Dokument danach außerhalb, wird nichts eingeordnet */
  scope?: DocumentVisibility,
): Promise<Classification> {
  return withActor(db, actor, (tx) =>
    changeWithinScope(tx, documentId, scope, () => classifyInTransaction(tx, documentId, input, scope)),
  );
}

/**
 * Wie einordnen, in einer laufenden Transaktion mit Akteur (Sammelbearbeitung). Mit dem Sichtbereich eines Mitarbeiters
 * nur Korrespondenten aus seiner Liste: Listen ändert nur der Inhaber (docs/zugaenge.md).
 */
export async function classifyInTransaction(
  tx: Transaction,
  documentId: string,
  input: ClassificationInput,
  scope?: DocumentVisibility,
): Promise<Classification> {
  // Institute unter Aufsicht bewahren Buchungsbelege zehn Jahre auf (Art. 97 § 19a Abs. 3 EGAO)
  const [companySettings] = await tx.execute<{ aufsicht: boolean }>(
    sql`select aufsicht from einstellungen where id = 1`,
  );
  const retention = retentionEnd(input.art, input.entstanden, {
    freiwilligBis: input.freiwilligBis,
    aufsicht: companySettings?.aufsicht ?? false,
  });
  const name = input.korrespondent?.trim();
  const correspondent = !name
    ? null
    : scope?.scope
      ? await listedCorrespondent(tx, name, scope, documentId)
      : await correspondentByName(tx, name);
  // Das Formular schickt den Namen aus der letzten Einordnung mit, auch wenn ihn das Dokument nicht mehr hat: Er bleibt
  const kept = name && !correspondent ? ((await currentClassification(tx, documentId))?.korrespondent ?? null) : null;
  if (name && !correspondent && kept?.toLowerCase() !== name.toLowerCase())
    throw ownerRequired(CORRESPONDENT_REQUIRES_OWNER);
  const [created] = await tx
    .insert(classificationsTable)
    .values({
      dokumentId: documentId,
      art: input.art,
      entstanden: input.entstanden,
      fristBis: retention.bis,
      titel: input.titel || null,
      korrespondent: correspondent?.name ?? kept,
    })
    .returning();
  if (correspondent) await setCorrespondent(tx, documentId, correspondent.id);
  return created!;
}

/**
 * Was beim Einordnen herauskäme, ohne etwas zu speichern: Frist, Jahre und, wenn `checkHolds`, ob `entstanden`
 * in einer offenen Sperre liegt (Mitarbeiter sehen nie Sperren, docs/zugaenge.md). `aufsicht` liest der Server wie
 * beim Einordnen aus den Einstellungen.
 */
export async function previewRetention(
  db: Database,
  input: RetentionPreviewInput,
  { checkHolds }: { checkHolds: boolean },
): Promise<RetentionPreview> {
  const [companySettings] = await db.execute<{ aufsicht: boolean }>(
    sql`select aufsicht from einstellungen where id = 1`,
  );
  const supervised = companySettings?.aufsicht ?? false;
  const retention = retentionEnd(input.art, input.entstanden, {
    freiwilligBis: input.freiwilligBis,
    aufsicht: supervised,
  });
  const years = statutoryYears(input.art, { aufsicht: supervised });
  if (!checkHolds) return { ...retention, jahre: years };
  const [row] = await db.execute<{ gesperrt: boolean }>(
    sql`select exists (select 1 from sperren s where s.aufgehoben_am is null and ${input.entstanden}::date between s.von and s.bis) as gesperrt`,
  );
  return { ...retention, jahre: years, gesperrt: row?.gesperrt ?? false };
}

export async function currentClassification(
  db: Database | Transaction,
  documentId: string,
): Promise<Classification | null> {
  const [e] = await db
    .select()
    .from(classificationsTable)
    .where(eq(classificationsTable.dokumentId, documentId))
    .orderBy(desc(classificationsTable.erstelltAm), desc(classificationsTable.id))
    .limit(1);
  return e ?? null;
}

export const ListGroup = z.enum([
  "alle",
  "offen",
  "pflicht",
  "freiwillig",
  "frei",
  "loeschbar",
  "geloescht",
  "erechnung_ungueltig",
]);
export type ListGroup = z.infer<typeof ListGroup>;

const isDeleted = sql`exists (select 1 from loeschungen l where l.dokument_id = d.id and l.bestaetigt_am is not null)`;
/**
 * SQL: Eine offene Sperre liegt über dem Dokument, auch über einem früheren Datum (belegt_gesperrte_dokumente, dieselbe
 * Regel wie beim Löschen); d ist die Zeile aus dokumente
 */
export const underHold = sql`d.id in (select g.id from belegt_gesperrte_dokumente() g(id))`;

/**
 * SQL-Bedingung für eine Gruppe; d ist die Zeile aus dokumente, e ihre neueste Einordnung (oder NULL). Gelöschte
 * Dokumente zeigt nur die Gruppe „geloescht“.
 */
export function listGroupCondition(group: ListGroup, today: string) {
  if (group === "geloescht") return isDeleted;
  return sql`not ${isDeleted} and ${activeListGroupCondition(group, today)}`;
}

function activeListGroupCondition(group: Exclude<ListGroup, "geloescht">, today: string) {
  switch (group) {
    case "loeschbar":
      return sql`e.id is not null and (e.art = 'frei' or e.frist_bis < ${today}::date) and not ${underHold} and ${extensionOver(today)}`;
    case "alle":
      return sql`true`;
    case "offen":
      return sql`e.id is null`;
    case "pflicht":
      return sql`e.art in (${sql.join(
        STATUTORY_KINDS.map((a) => sql`${a}`),
        sql`, `,
      )})`;
    case "freiwillig":
      return sql`e.art = 'freiwillig'`;
    case "frei":
      return sql`e.art = 'frei'`;
    // Vom KoSIT-Validator abgelehnt (server/e-invoice/validation.ts)
    case "erechnung_ungueltig":
      return sql`exists (select 1 from erechnung_pruefungen p where p.dokument_id = d.id and not p.gueltig)`;
  }
}

export const HoldInput = z
  .object({ grund: z.string().trim().min(1).max(500), von: DateInput, bis: DateInput })
  .refine((s) => s.von <= s.bis, {
    message: "„von“ liegt nach „bis“",
  });

export async function createHold(db: Database, input: z.infer<typeof HoldInput>, actor: string): Promise<Hold> {
  const [created] = await withActor(db, actor, (tx) => tx.insert(holdsTable).values(input).returning());
  return created!;
}

export async function releaseHold(db: Database, id: string, actor: string): Promise<Hold | null> {
  const [s] = await withActor(db, actor, (tx) =>
    tx
      .update(holdsTable)
      .set({ aufgehobenAm: new Date() })
      .where(and(eq(holdsTable.id, id), isNull(holdsTable.aufgehobenAm)))
      .returning(),
  );
  return s ?? null;
}

export function listHolds(db: Database): Promise<Hold[]> {
  return db.select().from(holdsTable).orderBy(desc(holdsTable.angelegtAm));
}

/**
 * Zahlen für die Seite Fristen. Gesperrt: laut einer Einordnung im Zeitraum einer offenen Sperre entstanden. Löschbar: Frist abgelaufen
 * (oder frei), nicht gesperrt und nicht mehr verlängert; gelöscht wird trotzdem nur nach Bestätigung (§ 147 Abs. 3 Satz 5 AO).
 */
export async function retentionOverview(db: Database, today: string): Promise<RetentionOverview> {
  const rows = await runWithoutJit<{ art: string | null; anzahl: string; gesperrt: string; loeschbar: string }>(
    db,
    sql`
    with aktuell as (
      select d.id, e.art, e.entstanden, e.frist_bis,
             exists (select 1 from loeschungen l where l.dokument_id = d.id and l.bestaetigt_am is not null) as geloescht,
             ${underHold} as gesperrt,
             ${extensionOver(today)} as unverlaengert
        from dokumente d
        left join lateral (select * from einordnungen x where x.dokument_id = d.id order by x.erstellt_am desc, x.id desc limit 1) e on true
    )
    select art, count(*) as anzahl,
           count(*) filter (where gesperrt) as gesperrt,
           count(*) filter (where art is not null and not gesperrt and unverlaengert and (frist_bis is null or frist_bis < ${today}::date)) as loeschbar
      from aktuell where not geloescht group by art`,
  );
  const countsByKind: Record<string, number> = {};
  let total = 0;
  let unclassified = 0;
  let held = 0;
  let deletable = 0;
  for (const z of rows) {
    const n = Number(z.anzahl);
    total += n;
    held += Number(z.gesperrt);
    deletable += Number(z.loeschbar);
    if (z.art === null) unclassified = n;
    else countsByKind[z.art] = n;
  }
  return { gesamt: total, offen: unclassified, jeArt: countsByKind, gesperrt: held, loeschbar: deletable };
}
