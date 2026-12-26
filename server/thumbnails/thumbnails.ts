import { eq, sql } from "drizzle-orm";
import { sanitizeStoredText } from "../content/invoice.ts";
import { thumbnailsTable } from "../db/schema.ts";
import type { DocumentEnvironment } from "../documents/documents.ts";
import { isTransientPdfError } from "../pdf/reader.ts";
import { loadOriginal } from "../speicher/original.ts";
import { isUnavailable } from "../unavailable.ts";
import { IMAGE_TYPES, pageCount, renderThumbnail } from "./raster.ts";

/*
 * Vorschaubilder für Liste und Kacheln, erzeugt im Worker: die erste Seite eines PDFs, ein verkleinertes JPEG oder PNG
 * und bei Office-Dateien die erste Seite ihrer Ansicht (server/preview/). Mails, Text und alles andere bekommen keins;
 * die Oberfläche zeigt dort ein Symbol. Abgeleitet wie die Ansicht, maßgeblich bleibt das Original.
 */

/** Größer wird kein Vorschaubild gespeichert; 300 px breit sind es meist 20 bis 60 KB */
export const MAX_THUMBNAIL_BYTES = 1024 * 1024;

/**
 * Erzeugt Vorschaubilder für Dokumente ohne, die nicht gelöscht sind. Ein Fehler der Datei wird festgehalten, damit sie
 * nicht in jedem Lauf wieder scheitert; fehlt der Speicher kurz oder ist der Leser für PDFs gerade nicht zu haben, endet
 * der Lauf ohne Eintrag.
 */
export async function generateThumbnails(
  { db, speicher }: DocumentEnvironment,
  { stapel = 10, zeitlimit }: { stapel?: number; zeitlimit?: number } = {},
) {
  const typen = sql`array[${sql.join(
    ["application/pdf", ...IMAGE_TYPES].map((t) => sql`${t}`),
    sql`, `,
  )}]::text[]`;
  const offen = await db.execute<{ id: string; sha256: string; mime_type: string; ansicht: boolean }>(sql`
    select d.id, d.sha256, d.mime_type, a.pdf is not null as ansicht from dokumente d
      left join ansichten a on a.dokument_id = d.id
     where (d.mime_type = any(${typen}) or a.pdf is not null)
       and not exists (select 1 from vorschaubilder v where v.dokument_id = d.id)
       and not exists (select 1 from loeschungen l where l.dokument_id = d.id and l.bestaetigt_am is not null)
     order by d.eingegangen_am desc limit ${stapel}`);
  let erzeugt = 0;
  let fehler = 0;
  for (const d of offen) {
    let bild: Uint8Array;
    let seiten: number | null = null;
    try {
      // Office: aus der Ansicht, die schon ein PDF ist; sonst aus dem Original
      const quelle = d.ansicht
        ? await db
            .execute<{ pdf: Buffer }>(sql`select pdf from ansichten where dokument_id = ${d.id}`)
            .then(([a]) => new Uint8Array(a!.pdf))
        : await loadOriginal({ db, speicher }, d.sha256);
      const typ = d.ansicht ? "application/pdf" : d.mime_type;
      bild = await renderThumbnail(quelle, typ, zeitlimit);
      // Die Seitenzahl nebenbei; fehlt sie, bleibt das Bild trotzdem
      if (typ === "application/pdf") seiten = await pageCount(quelle).catch(() => null);
      if (bild.byteLength > MAX_THUMBNAIL_BYTES) throw new Error("Vorschaubild zu groß");
    } catch (err) {
      if (isUnavailable(err) || (err instanceof Error && isTransientPdfError(err)))
        return { erzeugt, fehler, meldung: err.message };
      const meldung = sanitizeStoredText(
        (err instanceof Error ? err.message : "Kein Vorschaubild").split("\n")[0]!.slice(0, 300),
      );
      await db.insert(thumbnailsTable).values({ dokumentId: d.id, fehler: meldung }).onConflictDoNothing();
      fehler++;
      continue;
    }
    await db
      .insert(thumbnailsTable)
      .values({ dokumentId: d.id, bild: Buffer.from(bild), seiten })
      .onConflictDoNothing();
    erzeugt++;
  }
  return { erzeugt, fehler };
}

/** Das Vorschaubild eines Dokuments (PNG oder JPEG, siehe thumbnailMimeType), null ohne (noch nicht erzeugt, nicht möglich) */
export async function getThumbnail(db: DocumentEnvironment["db"], dokumentId: string): Promise<Uint8Array | null> {
  const [v] = await db
    .select({ bild: thumbnailsTable.bild })
    .from(thumbnailsTable)
    .where(eq(thumbnailsTable.dokumentId, dokumentId));
  return v?.bild ? new Uint8Array(v.bild) : null;
}
