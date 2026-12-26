import { akteurEinstellung } from "@speicherstadt/gobd-kern/sql";
import { sql } from "drizzle-orm";
import type { Database } from "./client.ts";

export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

const EINSTELLUNG = akteurEinstellung("belegt");

/**
 * Nimmt die Sperre des Audit-Logs, die sonst erst der Trigger des ersten Eintrags nimmt (belegt_audit_chain). Wer die
 * Ordnung eines Dokuments ändert, nimmt sie vor den Zeilen: Hielte einer eine Zeile und wartete auf die Sperre, der
 * andere umgekehrt, bräche Postgres eine der Änderungen ab
 */
export const lockAuditLog = (tx: Transaction) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext('belegt.audit_chain'))`);

/** Transaktion, deren Änderungen das Audit-Log dem Akteur zuschreibt (Einstellung belegt.actor) */
export function withActor<T>(db: Database, actor: string, work: (tx: Transaction) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config(${EINSTELLUNG}, ${actor}, true)`);
    return work(tx);
  });
}
