import { Worker } from "node:worker_threads";

/*
 * Reguläre Ausdrücke aus Zuordnungsregeln mit Zeitlimit. Die Engine von JavaScript (in Bun JavaScriptCore) kennt kein
 * Zeitlimit, und ein Ausdruck wie (a+)+$ braucht auf „aaaa…!“ exponentiell lange (katastrophales Backtracking). RE2
 * gäbe es nur als native Abhängigkeit. Deshalb läuft jeder Ausdruck in einem eigenen Thread (node:worker_threads, in
 * Bun und Node gleich); antwortet er nicht innerhalb des Zeitlimits, wird der Thread beendet und der Ausdruck trifft
 * nicht, wie bei Paperless-ngx (src/documents/regex.py, safe_regex_search mit 0,1 Sekunden). Dazu begrenzen die Länge
 * des Ausdrucks (shared/matching.ts) und des Texts den Aufwand.
 */

/** Zeitlimit je Ausdruck in Millisekunden, wie MATCH_REGEX_TIMEOUT_SECONDS in Paperless-ngx */
export const REGEX_TIMEOUT = 100;

/** Längster Text, den ein Ausdruck durchsucht */
export const REGEX_MAX_TEXT = 200_000;

const CODE = `
const { parentPort } = require("node:worker_threads");
parentPort.on("message", ({ muster, flags, text }) => {
  try {
    parentPort.postMessage({ treffer: new RegExp(muster, flags).test(text) });
  } catch (err) {
    parentPort.postMessage({ fehler: String(err && err.message || err) });
  }
});`;

export type RegexResult = { treffer: boolean } | { fehler: "zeitlimit" | "ungueltig" };

let thread: Worker | null = null;
let queue: Promise<unknown> = Promise.resolve();

/** Der Thread, bereit für Nachrichten; sein Start zählt nicht zum Zeitlimit */
async function getWorker(): Promise<Worker> {
  if (!thread) {
    const fresh = new Worker(CODE, { eval: true });
    // Der Thread hält den Prozess nicht am Leben (Tests, Ende des Workers)
    fresh.unref();
    await new Promise((ready) => fresh.once("online", ready));
    thread = fresh;
  }
  return thread;
}

async function terminate() {
  const t = thread;
  thread = null;
  await t?.terminate();
}

async function runOnce(pattern: string, flags: string, text: string, timeout: number): Promise<RegexResult> {
  const t = await getWorker();
  return new Promise((done) => {
    const cleanup = () => {
      clearTimeout(timer);
      t.off("message", onMessage);
      t.off("error", onCrash);
    };
    const onMessage = (m: { treffer?: boolean; fehler?: string }) => {
      cleanup();
      done(m.fehler === undefined ? { treffer: Boolean(m.treffer) } : { fehler: "ungueltig" });
    };
    const onCrash = () => {
      cleanup();
      void terminate().then(() => done({ fehler: "ungueltig" }));
    };
    const timer = setTimeout(() => {
      cleanup();
      void terminate().then(() => done({ fehler: "zeitlimit" }));
    }, timeout);
    t.on("message", onMessage);
    t.on("error", onCrash);
    t.postMessage({ muster: pattern, flags, text: text.slice(0, REGEX_MAX_TEXT) });
  });
}

/**
 * Sucht den Ausdruck im Text, einer nach dem anderen im selben Thread. Ein ungültiger Ausdruck oder einer über dem
 * Zeitlimit trifft nicht; das Ergebnis sagt, warum.
 */
export function regexSearch(
  pattern: string,
  text: string,
  {
    grossKleinEgal: ignoreCase = true,
    zeitlimit: timeout = REGEX_TIMEOUT,
  }: { grossKleinEgal?: boolean; zeitlimit?: number } = {},
): Promise<RegexResult> {
  const flags = ignoreCase ? "iu" : "u";
  const run = queue.then(() => runOnce(pattern, flags, text, timeout));
  queue = run.catch(() => undefined);
  return run;
}
