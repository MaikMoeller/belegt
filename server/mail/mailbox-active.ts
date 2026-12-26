import { eq } from "drizzle-orm";
import type { Database } from "../db/client.ts";
import { mailboxSourcesTable } from "../db/schema.ts";
import { NO_COMPANY_ACCESS } from "./company-access-error.ts";

/** Jemand hat das Postfach deaktiviert: kein Fehler am Postfach, der Abruf hört nur auf */
export class MailboxInactiveError extends Error {}

/** Wirft, wenn das Postfach deaktiviert ist; der Abruf fragt vor jeder Mail, damit „Deaktivieren“ sofort wirkt */
export async function assertActive(db: Database, quelleId: string): Promise<void> {
  const [q] = await db
    .select({
      aktiv: mailboxSourcesTable.aktiv,
      ciphertext: mailboxSourcesTable.ciphertext,
      firmenpostfachId: mailboxSourcesTable.firmenpostfachId,
    })
    .from(mailboxSourcesTable)
    .where(eq(mailboxSourcesTable.id, quelleId));
  if (!q || q.aktiv) return;
  throw new MailboxInactiveError(
    q.ciphertext || q.firmenpostfachId ? "Dieses Postfach ist deaktiviert. Aktiviere es zuerst." : NO_COMPANY_ACCESS,
  );
}
