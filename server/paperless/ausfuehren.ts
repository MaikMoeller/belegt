import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { countLabel } from "../../shared/count.ts";
import { decrypt } from "../crypto.ts";
import { withActor } from "../db/actor.ts";
import { importRunsTable, paperlessSourcesTable } from "../db/schema.ts";
import type { DocumentEnvironment } from "../documents/documents.ts";
import { MAX_UPLOAD } from "../runtime.ts";
import { type PaperlessFetch, paperlessApi } from "./api.ts";
import {
  AKTEUR,
  dokumentUebernehmen,
  erledigt,
  fehlerFesthalten,
  fehlerMeldung,
  type Vorbereitet,
  vorbereiten,
} from "./kern.ts";
import { exportEntfernen, exportPfad } from "./laeufe.ts";
import { isManifestName, parseManifest, parseManifestJson } from "./manifest.ts";
import { openZip } from "./zip.ts";

/*
 * Ein Lauf im Worker: der älteste, der wartet oder (nach einem Neustart) noch läuft. Er geht Dokument für Dokument vor,
 * überspringt, was schon ein Ergebnis hat, und fragt vor jedem Dokument, ob jemand abbrechen will. Fällt Paperless-ngx
 * aus oder lehnt das Token ab, endet der Lauf mit Fehler; ein neuer Lauf derselben Quelle macht dort weiter.
 */

export interface ImportOptionen {
  schluessel: Buffer;
  /** Ordner für hochgeladene Exporte, den Server und Worker teilen */
  importOrdner?: string;
  /** HTTP zu Paperless-ngx; Tests geben eigenes */
  abfragen?: PaperlessFetch;
}

/** Größte Manifest-Datei; darüber hilft ein Export mit --split-manifest */
const MAX_MANIFEST = 500 * 1024 * 1024;

type Ende = "fertig" | "abgebrochen";

const meldung = (err: unknown) => (err instanceof Error ? fehlerMeldung(err) : String(err)).slice(0, 1000);

async function abbruchGewuenscht(umgebung: DocumentEnvironment, id: string): Promise<boolean> {
  const [z] = await umgebung.db
    .select({ von: importRunsTable.abbrechenVon })
    .from(importRunsTable)
    .where(eq(importRunsTable.id, id));
  return !!z?.von;
}

const setzen = (umgebung: DocumentEnvironment, id: string, werte: Partial<typeof importRunsTable.$inferInsert>) =>
  withActor(umgebung.db, AKTEUR, (tx) => tx.update(importRunsTable).set(werte).where(eq(importRunsTable.id, id)));

async function apiLauf(
  umgebung: DocumentEnvironment,
  lauf: typeof importRunsTable.$inferSelect,
  o: ImportOptionen,
): Promise<Ende> {
  const [q] = await umgebung.db
    .select()
    .from(paperlessSourcesTable)
    .where(eq(paperlessSourcesTable.id, lauf.quelleId!));
  if (!q) throw new Error("Quelle fehlt");
  const api = paperlessApi({
    url: q.url,
    token: decrypt(o.schluessel, q.ciphertext).toString(),
    fetchRequest: o.abfragen,
  });
  const { fields: felder, names: namen, totalCount: anzahl } = await api.catalog();
  const v = await vorbereiten(umgebung.db, felder);
  await setzen(umgebung, lauf.id, { gesamt: anzahl, hinweise: v.hinweise });
  const fertig = await erledigt(umgebung.db, lauf.id);
  /** Geht die Liste einmal durch; „neues“, wenn etwas dabei war, das noch nicht dran war */
  const durchgang = async (): Promise<"abgebrochen" | "neues" | "nichts"> => {
    const vorher = fertig.size;
    for (let n = 1; ; n++) {
      const { documents: dokumente, hasNextPage: weiter } = await api.page(n, namen, fertig);
      for (const d of dokumente) {
        if (await abbruchGewuenscht(umgebung, lauf.id)) return "abgebrochen";
        const original = await api.original(d).catch((err: Error) => {
          // Ohne Verbindung oder ohne gültiges Token scheitert jedes weitere Dokument genauso: der Lauf endet
          if (/nicht erreichbar|Token/.test(err.message)) throw err;
          return err;
        });
        if (original instanceof Error) await fehlerFesthalten(umgebung.db, lauf.id, d, original.message);
        else await dokumentUebernehmen(umgebung, lauf.id, v, { ...d, pruefsumme: original.checksum }, original.bytes);
        fertig.add(d.id);
      }
      if (!weiter) return fertig.size > vorher ? "neues" : "nichts";
    }
  };
  // Verschwindet währenddessen ein Dokument in Paperless-ngx, rücken die folgenden eine Stelle vor, und eines fällt
  // zwischen zwei Seiten: Fertig ist der Import erst, wenn ein Durchgang nichts Neues mehr bringt
  for (;;) {
    const ergebnis = await durchgang();
    if (ergebnis !== "neues") return ergebnis === "nichts" ? "fertig" : ergebnis;
  }
}

async function exportLauf(
  umgebung: DocumentEnvironment,
  lauf: typeof importRunsTable.$inferSelect,
  o: ImportOptionen,
): Promise<Ende> {
  if (!o.importOrdner) throw new Error("Kein Importordner eingerichtet (IMPORT_ORDNER)");
  const zip = await openZip(exportPfad(o.importOrdner, lauf.id));
  try {
    const namen = [...zip.entries.keys()].filter(isManifestName);
    if (!namen.length) throw new Error("manifest.json fehlt; ist das ein Export von Paperless-ngx?");
    const teile: unknown[] = [];
    for (const name of namen) {
      try {
        teile.push(parseManifestJson(new TextDecoder().decode(await zip.read(name, MAX_MANIFEST))));
      } catch (err) {
        throw new Error(`${name}: ${err instanceof SyntaxError ? "kein gültiges JSON" : meldung(err)}`);
      }
    }
    const exp = parseManifest(teile);
    const v: Vorbereitet = await vorbereiten(umgebung.db, exp.fields);
    const hinweise = [
      ...v.hinweise,
      ...(exp.trashCount
        ? [`${countLabel(exp.trashCount, "Dokument", "Dokumente")} im Papierkorb von Paperless-ngx nicht übernommen`]
        : []),
    ];
    await setzen(umgebung, lauf.id, { gesamt: exp.documents.length, hinweise });
    const fertig = await erledigt(umgebung.db, lauf.id);
    for (const d of exp.documents) {
      if (fertig.has(d.id)) continue;
      if (await abbruchGewuenscht(umgebung, lauf.id)) return "abgebrochen";
      if (!d.fileName) {
        await fehlerFesthalten(umgebung.db, lauf.id, d, "Original fehlt im Export (exportiert mit --data-only?)");
        continue;
      }
      const bytes = await zip.read(d.fileName, MAX_UPLOAD).catch((err: Error) => err);
      if (bytes instanceof Error) await fehlerFesthalten(umgebung.db, lauf.id, d, bytes.message);
      else await dokumentUebernehmen(umgebung, lauf.id, v, d, bytes);
    }
    return "fertig";
  } finally {
    await zip.close();
  }
}

/**
 * Führt den nächsten offenen Lauf aus, bis er fertig, abgebrochen oder gescheitert ist; null, wenn keiner wartet. Ein
 * hochgeladener Export wird danach aus dem Importordner entfernt.
 */
export async function naechsterImport(
  umgebung: DocumentEnvironment,
  o: ImportOptionen,
): Promise<{ id: string; status: "fertig" | "abgebrochen" | "fehler"; meldung?: string } | null> {
  const [offen] = await umgebung.db
    .select()
    .from(importRunsTable)
    .where(inArray(importRunsTable.status, ["wartet", "laeuft"]))
    .orderBy(asc(importRunsTable.erstelltAm), asc(importRunsTable.id))
    .limit(1);
  if (!offen) return null;
  if (offen.status === "wartet") {
    const [begonnen] = await withActor(umgebung.db, AKTEUR, (tx) =>
      tx
        .update(importRunsTable)
        .set({ status: "laeuft", begonnenAm: sql`now()` })
        .where(and(eq(importRunsTable.id, offen.id), eq(importRunsTable.status, "wartet")))
        .returning(),
    );
    if (!begonnen) return null;
  }
  try {
    const ende = offen.art === "api" ? await apiLauf(umgebung, offen, o) : await exportLauf(umgebung, offen, o);
    await setzen(umgebung, offen.id, { status: ende, beendetAm: new Date() });
    if (offen.art === "export") await exportEntfernen(o.importOrdner, offen.id);
    return { id: offen.id, status: ende };
  } catch (err) {
    await setzen(umgebung, offen.id, { status: "fehler", meldung: meldung(err), beendetAm: new Date() });
    if (offen.art === "export") await exportEntfernen(o.importOrdner, offen.id);
    return { id: offen.id, status: "fehler", meldung: meldung(err) };
  }
}
