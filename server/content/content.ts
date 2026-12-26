import { fileURLToPath } from "node:url";
import { extractEmbeddedXml } from "@speicherstadt/einvoice/read-pdf";
import type { PdfReader } from "@speicherstadt/pdf";
import { eq, sql } from "drizzle-orm";
import type { EInvoice } from "../../shared/api/documents.ts";
import { documentContentTable, thumbnailsTable } from "../db/schema.ts";
import type { DocumentEnvironment } from "../documents/documents.ts";
import { MBOX_MIME_TYPE } from "../documents/mail-archive.ts";
import { detectMimeType } from "../documents/mime-type.ts";
import { OFFICE_MIME_TYPES, officeText } from "../documents/office.ts";
import { looksLikeMail } from "../mail/bcc.ts";
import { withoutBcc } from "../mail/mail-head.ts";
import { isTransientPdfError, localizePdfError, pdfText } from "../pdf/reader.ts";
import { loadOriginal } from "../speicher/original.ts";
import { isUnavailable } from "../unavailable.ts";
import { parseInvoiceContent, sanitizeStoredText } from "./invoice.ts";
import { isOcrAvailable, MAX_PAGES, pdfScanText, readImageText, runProcess } from "./ocr.ts";

const OFFICE: string[] = Object.values(OFFICE_MIME_TYPES);
/** Was der Worker immer liest (ohne Texterkennung); unbekannte Dateien prüft er auf Office oder Text */
export const READABLE_MIME_TYPES = [
  "application/pdf",
  "application/xml",
  "text/plain",
  MBOX_MIME_TYPE,
  "application/octet-stream",
  ...OFFICE,
];

/** So viel Text wird höchstens gespeichert; für die Suche reicht das, das Original bleibt vollständig */
const MAX_TEXT = 1_000_000;

/** Namen eingebetteter E-Rechnungen: ZUGFeRD 1 und 2, Factur-X und XRechnung im PDF */
const EMBEDDED_INVOICE_NAME = /^(factur-x|zugferd-invoice|xrechnung)\.xml$/i;

export interface ExtractedContent {
  text: string;
  erechnung: EInvoice | null;
  /** Text aus der Texterkennung */
  ocr?: boolean;
}

/** Bilder, die Tesseract liest; HEIC nicht */
const IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"];

/** Ein PDF mit so wenig Text ist ein Scan */
const hasLittleText = (text: string) => text.replace(/\s/g, "").length < 20;

/** Gekürzt auf MAX_TEXT, ohne Zeichen, die Postgres nicht speichert (sanitizeStoredText) */
const limitTextForStorage = (text: string) => sanitizeStoredText(text.slice(0, MAX_TEXT));

export async function extractEmbeddedInvoiceXml(bytes: Uint8Array): Promise<string | null> {
  const embedded = await extractEmbeddedXml(bytes);
  return embedded && EMBEDDED_INVOICE_NAME.test(embedded.filename) ? embedded.xml : null;
}

/**
 * Text eines PDFs über den Leser für PDFs (server/pdf/reader.ts), bei einem Scan mit ocr über die Texterkennung. Das
 * PDF selbst öffnet dieser Prozess dabei nie.
 */
async function readPdfText(
  bytes: Uint8Array,
  erechnung: EInvoice | null,
  { ocr, deadline, reader }: { ocr: boolean; deadline?: number; reader?: PdfReader },
): Promise<ExtractedContent> {
  const text = await pdfText(bytes, { maxZeichen: MAX_TEXT, frist: deadline, leser: reader });
  if (ocr && hasLittleText(text))
    return { text: limitTextForStorage(await pdfScanText(bytes, { deadline, reader })), erechnung, ocr: true };
  return { text: limitTextForStorage(text), erechnung };
}

/** Der Typ, nach dem gelesen wird: Ältere Dokumente stehen als unbekannte Datei da, ihr Typ kommt dann aus dem Inhalt */
const contentMimeType = (bytes: Uint8Array, storedMimeType: string) =>
  storedMimeType === "application/octet-stream" ? detectMimeType(bytes) : storedMimeType;

/**
 * Liest Text und E-Rechnung aus einer Datei. Mit ocr gehen Bilder und PDFs ohne Text durch die Texterkennung, sonst
 * ergeben sie leeren Text.
 */
export async function readContent(
  bytes: Uint8Array,
  storedMimeType: string,
  { ocr = false } = {},
): Promise<ExtractedContent> {
  const mimeType = contentMimeType(bytes, storedMimeType);
  if (mimeType === "application/pdf") {
    const xml = await extractEmbeddedInvoiceXml(bytes);
    return readPdfText(bytes, xml ? parseInvoiceContent(xml) : null, { ocr });
  }
  if (OFFICE.includes(mimeType)) return { text: limitTextForStorage(officeText(bytes, mimeType)), erechnung: null };
  if (mimeType === "text/plain" || mimeType === MBOX_MIME_TYPE)
    return { text: withoutBcc(limitTextForStorage(new TextDecoder().decode(bytes))), erechnung: null };
  if (ocr && IMAGE_MIME_TYPES.includes(mimeType))
    return { text: limitTextForStorage(await readImageText(bytes)), erechnung: null, ocr: true };
  if (mimeType === "application/xml") {
    const xml = new TextDecoder().decode(bytes);
    return { text: "", erechnung: parseInvoiceContent(xml) };
  }
  return { text: "", erechnung: null };
}

/**
 * Das XML einer E-Rechnung: die Datei selbst (XRechnung) oder das in ein PDF eingebettete (ZUGFeRD, Factur-X); null,
 * wenn es keine E-Rechnung ist. Für die Prüfung mit dem KoSIT-Validator (server/erechnung/)
 */
export async function invoiceXml(bytes: Uint8Array, storedMimeType: string): Promise<string | null> {
  const mimeType = contentMimeType(bytes, storedMimeType);
  if (mimeType === "application/xml") {
    const xml = new TextDecoder().decode(bytes);
    return parseInvoiceContent(xml) ? xml : null;
  }
  if (mimeType !== "application/pdf") return null;
  const xml = await extractEmbeddedInvoiceXml(bytes);
  return xml && parseInvoiceContent(xml) ? xml : null;
}

const READER_SCRIPT = fileURLToPath(new URL("./read-worker.ts", import.meta.url));

/**
 * lesen mit Zeitlimit, ohne dass dieser Prozess eine fremde Datei selbst auseinandernimmt: Den Text eines PDFs holt
 * der Leser für PDFs in seinem Arbeitsprozess, alles andere (die eingebettete E-Rechnung, Office, Bilder) liest ein
 * eigener Bun-Prozess, der nach dem Zeitlimit beendet wird. Ein bösartiges oder kaputtes PDF hielte sonst den ganzen
 * Worker an, mit Mailabruf und Webhooks.
 */
export async function readContentInWorker(
  bytes: Uint8Array,
  storedMimeType: string,
  { ocr = false, timeoutMs = 10 * 60_000, reader }: { ocr?: boolean; timeoutMs?: number; reader?: PdfReader } = {},
): Promise<ExtractedContent> {
  const mimeType = contentMimeType(bytes, storedMimeType);
  if (mimeType !== "application/pdf") {
    // Als Gruppe: Mit ocr startet das Kind Tesseract, das mit ihm enden muss
    const output = await runProcess("bun", [READER_SCRIPT, mimeType, ocr ? "ocr" : ""], bytes, timeoutMs, {
      processGroup: true,
    });
    const processed = JSON.parse(output) as ExtractedContent | { fehler: string };
    if ("fehler" in processed) throw new Error(processed.fehler);
    return processed;
  }
  const deadline = Date.now() + timeoutMs;
  const output = await runProcess("bun", [READER_SCRIPT, mimeType, "erechnung"], bytes, timeoutMs);
  const { erechnung } = JSON.parse(output) as { erechnung: EInvoice | null };
  return readPdfText(bytes, erechnung, { ocr, deadline, reader }).catch((err) => {
    throw localizePdfError(err);
  });
}

/** invoiceXml im eigenen Prozess mit Zeitlimit, aus demselben Grund wie readContentInWorker */
export async function invoiceXmlInWorker(bytes: Uint8Array, mimeType: string, timeoutMs = 60_000) {
  const output = await runProcess("bun", [READER_SCRIPT, mimeType, "xml"], bytes, timeoutMs);
  return (JSON.parse(output) as { xml: string | null }).xml;
}

/** Ob ein Dokument der Text einer Mail ist, die als Datei im Archiv liegt; PDFs und Office-Dateien nie */
const isMailFile = (d: { mime_type: string; dateiname: string | null }) =>
  ["text/plain", MBOX_MIME_TYPE, "application/octet-stream"].includes(d.mime_type) &&
  looksLikeMail(d.mime_type, d.dateiname);

/**
 * Liest die Inhalte der Dokumente, die noch keine haben (PDF und XML, mit Texterkennung auch Bilder; nicht gelöscht).
 * Kommt die Texterkennung später dazu, liest es Scans und Bilder ohne Text noch einmal. Läuft im Worker, damit der
 * Upload schnell bleibt und jeder Weg ins Archiv erfasst ist. Ein Fehler wird festgehalten, damit dieselbe Datei
 * nicht in jedem Lauf wieder scheitert; antwortet der Speicher nicht, endet der Lauf ohne Eintrag. leser ist der Leser
 * für PDFs; Tests geben einen mit engen Grenzen.
 */
export async function extractPendingContent(
  { db, speicher }: DocumentEnvironment,
  {
    batchSize = 20,
    ocr = isOcrAvailable(),
    timeoutMs,
    reader,
  }: { batchSize?: number; ocr?: boolean; timeoutMs?: number; reader?: PdfReader } = {},
) {
  const readableTypes = sql`array[${sql.join(
    READABLE_MIME_TYPES.map((b) => sql`${b}`),
    sql`, `,
  )}]::text[]`;
  const imageTypes = sql`array[${sql.join(
    IMAGE_MIME_TYPES.map((b) => sql`${b}`),
    sql`, `,
  )}]::text[]`;
  const pending = await db.execute<{ id: string; sha256: string; mime_type: string; dateiname: string | null }>(sql`
    select d.id, d.sha256, d.mime_type, d.dateiname from dokumente d
      left join inhalte i on i.dokument_id = d.id
     where (d.mime_type = any(${readableTypes}) or (${ocr} and d.mime_type = any(${imageTypes})))
       and (i.dokument_id is null
            or (${ocr} and not i.ocr and i.fehler is null
                and (d.mime_type = 'application/pdf' or d.mime_type = any(${imageTypes}))
                -- Weniger als 20 Zeichen ohne Leerraum; zählt nur, bis es genug sind, statt jeden Text ganz umzuschreiben
                and i.text !~ '([^[:space:]][[:space:]]*){20}'))
       and not exists (select 1 from loeschungen l where l.dokument_id = d.id and l.bestaetigt_am is not null)
     order by d.eingegangen_am limit ${batchSize}`);
  let processed = 0;
  let failed = 0;
  const transient: string[] = [];
  for (const d of pending) {
    try {
      const bytes = await loadOriginal({ db, speicher }, d.sha256);
      const g = await readContentInWorker(bytes, d.mime_type, { ocr, timeoutMs, reader });
      const text = isMailFile(d) ? withoutBcc(g.text, true) : g.text;
      const values = { text, erechnung: g.erechnung, ocr: g.ocr ?? false, fehler: null, erzeugtAm: new Date() };
      await db
        .insert(documentContentTable)
        .values({ dokumentId: d.id, ...values })
        .onConflictDoUpdate({ target: documentContentTable.dokumentId, set: values });
      processed++;
    } catch (err) {
      // Nicht die Schuld der Datei (Herunterfahren, zu viele Aufträge): beim nächsten Lauf noch einmal
      if (isTransientPdfError(err)) {
        transient.push((err as Error).message);
        continue;
      }
      if (isUnavailable(err)) return { processed, failed, meldung: err.message };
      // Die Meldung eines Datenbankfehlers enthält die Parameter, also den Text; sie gehört nicht in die Zeile
      const message = sanitizeStoredText(
        (err instanceof Error && !(err.cause || "code" in err) ? err.message : "Nicht lesbar")
          .split("\n")[0]!
          .slice(0, 500),
      );
      await db
        .insert(documentContentTable)
        .values({ dokumentId: d.id, fehler: message })
        .onConflictDoUpdate({ target: documentContentTable.dokumentId, set: { fehler: message } });
      failed++;
    }
  }
  return { processed, failed, ...(transient[0] && { meldung: transient[0] }) };
}

/**
 * Nimmt Blindkopien aus Texten, die Belegt vor withoutBcc gelesen hat. Läuft beim Start des Workers; der Text ist
 * abgeleitet, das Original bleibt. Gibt zurück, wie viele Texte sich geändert haben
 */
export async function removeBccFromTexts(db: DocumentEnvironment["db"]): Promise<number> {
  const candidates = await db.execute<{ id: string; mime_type: string; dateiname: string | null }>(sql`
    select d.id, d.mime_type, d.dateiname from inhalte i join dokumente d on d.id = i.dokument_id
     where d.mime_type in ('text/plain', 'application/octet-stream') and i.text ~* '(^|\n|\r)(resent-)?bcc[ \t]*:'`);
  const changed: string[] = [];
  for (const d of candidates) {
    const [row] = await db
      .select({ text: documentContentTable.text })
      .from(documentContentTable)
      .where(eq(documentContentTable.dokumentId, d.id));
    const text = row && withoutBcc(row.text, isMailFile(d));
    if (text === undefined || text === row!.text) continue;
    await db.update(documentContentTable).set({ text }).where(eq(documentContentTable.dokumentId, d.id));
    changed.push(d.id);
  }
  return changed.length;
}

export async function contentForDocument(db: DocumentEnvironment["db"], documentId: string) {
  const [i] = await db
    .select({
      erechnung: documentContentTable.erechnung,
      fehler: documentContentTable.fehler,
      ocr: documentContentTable.ocr,
      textLaenge: sql<number>`length(${documentContentTable.text})`,
      seiten: thumbnailsTable.seiten,
    })
    .from(documentContentTable)
    // Die Seitenzahl zählt das Vorschaubild mit; ohne sie (Bild noch nicht erzeugt oder nicht möglich) fehlt der Hinweis
    .leftJoin(thumbnailsTable, eq(thumbnailsTable.dokumentId, documentContentTable.dokumentId))
    .where(eq(documentContentTable.dokumentId, documentId));
  if (!i) return null;
  const { seiten, ...rest } = i;
  return {
    ...rest,
    erechnung: i.erechnung as EInvoice | null,
    textLaenge: Number(i.textLaenge),
    ocrSeiten: i.ocr && !i.fehler && seiten && seiten > MAX_PAGES ? { gelesen: MAX_PAGES, gesamt: seiten } : null,
  };
}

/** Ein Ausschnitt des gelesenen Texts, für Programme, die nicht alles auf einmal brauchen */
export async function documentText(db: DocumentEnvironment["db"], documentId: string, offset = 0, length = 20_000) {
  const [i] = await db
    .select({
      text: sql<string>`substr(${documentContentTable.text}, ${offset + 1}, ${length})`,
      gesamt: sql<number>`length(${documentContentTable.text})`,
    })
    .from(documentContentTable)
    .where(eq(documentContentTable.dokumentId, documentId));
  return i ? { text: i.text, von: offset, gesamt: Number(i.gesamt) } : null;
}
