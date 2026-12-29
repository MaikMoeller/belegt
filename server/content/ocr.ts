import { spawnSync } from "node:child_process";
import type { PdfInfo, PdfReader } from "@speicherstadt/pdf";
import { childEnv, MAX_MEMORY_BYTES, spawnIsolated, watchMemory } from "../child-process.ts";
import { backgroundReader, checkDeadline, DPI, MAX_PIXELS, rasterizePage, sourceFromBytes } from "../pdf/reader.ts";

/**
 * Texterkennung mit Tesseract (Kommandozeile, wie bei vielen Archiven). Die Seiten gescannter PDFs rastert vorher der
 * Leser für PDFs (server/pdf/reader.ts). Tesseract läuft als eigener Prozess mit Zeitlimit, damit eine schwere Datei den
 * Worker nicht aufhält. Fehlt es, gibt es keinen Text aus Scans; alles andere läuft weiter.
 */

/** Sprachen für Tesseract, etwa „deu+eng“ */
export const ocrLanguages = () => process.env.OCR_SPRACHEN || "deu+eng";
/** Höchstens so viele Seiten eines gescannten PDFs */
export const MAX_PAGES = 50;
const DEFAULT_TIMEOUT_MS = 120_000;

let cachedAvailability: boolean | undefined;
/** Ob Tesseract installiert ist; einmal geprüft */
export const isOcrAvailable = () =>
  (cachedAvailability ??= spawnSync("tesseract", ["--version"], { stdio: "ignore", env: childEnv() }).status === 0);

/** Warum ein Programm scheiterte: ein fester Text ohne Inhalt der Datei, den read-worker.ts deshalb weitergeben darf */
const programmFehler = (program: string, grund: string) =>
  Object.assign(new Error(`${program}: ${grund}`), { childProcess: true });
export const istProgrammFehler = (err: unknown): err is Error => err instanceof Error && "childProcess" in err;

/**
 * Startet ein Programm mit Eingabe auf stdin und gibt stdout zurück, ohne die Umgebung der App (server/child-process.ts).
 * Nach dem Zeitlimit oder über der Speichergrenze wird es beendet. Mit processGroup läuft es in einer eigenen Prozessgruppe,
 * und beide Grenzen beenden auch die Programme, die es selbst startet (etwa Tesseract im Kind von createArchiveCopyInWorker);
 * sonst rechneten die ohne Grenze weiter. Was es auf stderr schreibt, steht in keiner Meldung: Es kann die Datei zitieren.
 */
export function runProcess(
  program: string,
  args: string[],
  eingabe?: Uint8Array,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  { processGroup = false, memoryLimit = MAX_MEMORY_BYTES }: { processGroup?: boolean; memoryLimit?: number } = {},
): Promise<string> {
  return new Promise((ok, fehler) => {
    const p = spawnIsolated(program, args, { group: processGroup });
    const abbruch = new AbortController();
    const abbrechen = (grund: string) => {
      if (abbruch.signal.aborted) return;
      abbruch.abort(grund);
      try {
        if (processGroup && p.pid) process.kill(-p.pid, "SIGKILL");
        else p.kill("SIGKILL");
      } catch {
        p.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => abbrechen("Zeitlimit"), timeoutMs);
    const messungBeenden = watchMemory(p.pid, memoryLimit, () => abbrechen("zu viel Speicher"));
    const aufraeumen = () => {
      clearTimeout(timer);
      messungBeenden();
    };
    const output: Buffer[] = [];
    p.stdout.on("data", (d: Buffer) => output.push(d));
    p.stderr.resume();
    p.on("error", (err) => {
      aufraeumen();
      fehler(err);
    });
    p.on("close", (code, signal) => {
      aufraeumen();
      if (abbruch.signal.aborted) fehler(programmFehler(program, `abgebrochen (${abbruch.signal.reason})`));
      else if (code === 0) ok(Buffer.concat(output).toString("utf8"));
      else fehler(programmFehler(program, signal ? `abgebrochen (${signal})` : `beendet mit Code ${code}`));
    });
    p.stdin.on("error", () => {});
    p.stdin.end(eingabe ? Buffer.from(eingabe) : undefined);
  });
}

/**
 * Text aus einem Bild (JPEG, PNG, WebP, TIFF). Mit dpi gilt diese Auflösung statt der Angabe im Bild: Die Seitenbilder
 * des Lesers tragen keine
 */
export const readImageText = (bytes: Uint8Array, { dpi, timeoutMs }: { dpi?: number; timeoutMs?: number } = {}) =>
  runProcess(
    "tesseract",
    ["stdin", "stdout", "-l", ocrLanguages(), ...(dpi ? ["--dpi", String(dpi)] : [])],
    bytes,
    timeoutMs,
  );

/**
 * Prüft die Seiten eines PDFs, bevor sie gerastert werden: Jede der ersten MAX_PAGES Seiten hat mit DPI höchstens
 * MAX_BILDPUNKTE. Mit rejectExtraPages ist ein PDF mit mehr Seiten ein Fehler, sonst zählen nur die ersten. Ergebnis: die
 * Zahl der Seiten, die gerastert werden.
 */
export function checkPageLimits(
  info: PdfInfo,
  { rejectExtraPages = false }: { rejectExtraPages?: boolean } = {},
): number {
  if (rejectExtraPages && info.pages > MAX_PAGES)
    throw new Error(`Zu viele Seiten (${info.pages}, höchstens ${MAX_PAGES})`);
  const pages = Math.min(info.pages, MAX_PAGES);
  for (const [i, { width, height }] of info.sizes.slice(0, pages).entries()) {
    const pixels = ((width * DPI) / 72) * ((height * DPI) / 72);
    if (!(pixels <= MAX_PIXELS)) throw new Error(`Seite ${i + 1} zu groß (${width} × ${height} pt)`);
  }
  return pages;
}

/** Text aus einem gescannten PDF: jede Seite als Bild mit 300 dpi, dann Tesseract */
export async function pdfScanText(
  bytes: Uint8Array,
  { reader = backgroundReader, deadline }: { reader?: PdfReader; deadline?: number } = {},
): Promise<string> {
  const source = sourceFromBytes(bytes);
  const info = await reader.info(source);
  const pages = checkPageLimits(info);
  const texts: string[] = [];
  for (const [i, size] of info.sizes.slice(0, pages).entries()) {
    checkDeadline(deadline);
    const image = await rasterizePage(reader, source, i + 1, size);
    texts.push(await readImageText(image.bytes, { dpi: DPI }));
  }
  return texts.join("\f");
}
