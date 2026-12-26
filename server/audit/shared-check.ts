import type { Finding } from "../../shared/api/operations.ts";
import type { Database } from "../db/client.ts";
import { listIntegrityFindings } from "../documents/documents.ts";

interface Runs {
  /** Endet mit dem letzten begonnenen oder wartenden Lauf, auch wenn er scheitert */
  last: Promise<unknown>;
  /** Der Lauf, der noch nicht begonnen hat */
  waiting?: Promise<Finding[]>;
}
const runsByDatabase = new WeakMap<Database, Runs>();

/**
 * Prüft Hash-Kette, Kopf und Siegel wie pruefen, aber höchstens einmal zugleich: Jeder Lauf liest das ganze Audit-Log
 * und hält so lange eine Verbindung. Wer während eines Laufs fragt, bekommt mit allen anderen Wartenden den nächsten.
 * Das Ergebnis gilt so immer für einen Lauf, der nach der Frage begann, nie für einen älteren Stand.
 */
export function sharedCheck(db: Database): Promise<Finding[]> {
  const runs = runsByDatabase.get(db) ?? { last: Promise.resolve() };
  runsByDatabase.set(db, runs);
  if (runs.waiting) return runs.waiting;
  const run = runs.last.then(() => {
    runs.waiting = undefined;
    return listIntegrityFindings(db);
  });
  runs.waiting = run;
  runs.last = run.catch(() => {});
  return run;
}
