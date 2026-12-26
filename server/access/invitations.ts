import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, gt, isNull, ne, sql } from "drizzle-orm";
import type { Accesses, Invitation, OpenInvitation } from "../../shared/api/access.ts";
import type { Permission, Scope } from "../../shared/roles.ts";
import { withActor } from "../db/actor.ts";
import type { Database } from "../db/client.ts";
import { invitationsTable, passwordLinksTable, session, user } from "../db/schema.ts";

/** Kopfzeile, mit der die Registrierung das Token einer Einladung mitschickt */
export const INVITATION_HEADER = "x-belegt-einladung";
/** Kopfzeile mit dem Einrichtungscode für das erste Konto */
export const SETUP_CODE_HEADER = "x-belegt-einrichtungscode";

/** Wie lange ein Link gilt */
export const INVITATION_VALID_HOURS = 72;

/** Gespeichert wird nur der SHA-256; wer die Datenbank liest, kann keine Einladung einlösen */
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

const redeemableInvitation = (token: string) =>
  and(
    eq(invitationsTable.tokenHash, hash(token)),
    isNull(invitationsTable.eingeloestAm),
    isNull(invitationsTable.zurueckgezogenAm),
    gt(invitationsTable.gueltigBis, sql`now()`),
  );

export type PublicInvitation = Invitation;

/** Der Zeitraum, den ein Prüfer sehen darf (Z1), beide Tage eingeschlossen */
export interface AccessDateRange {
  von: string;
  bis: string;
}

export type InvitedAccess =
  | { rolle: "steuerberatung"; zeitraum?: undefined; recht?: undefined; sichtbereich?: undefined }
  | { rolle: "pruefer"; zeitraum: AccessDateRange; recht?: undefined; sichtbereich?: undefined }
  | { rolle: "mitarbeiter"; zeitraum?: undefined; recht: Permission; sichtbereich: Scope };

export async function createInvitation(
  db: Database,
  { rolle, zeitraum, recht: permission, sichtbereich }: InvitedAccess,
  actor: string,
): Promise<{ einladung: PublicInvitation; token: string }> {
  const token = randomBytes(32).toString("base64url");
  const [created] = await withActor(db, actor, (tx) =>
    tx
      .insert(invitationsTable)
      .values({
        tokenHash: hash(token),
        rolle,
        zeitraumVon: zeitraum?.von ?? null,
        zeitraumBis: zeitraum?.bis ?? null,
        recht: permission ?? null,
        sichtbereich: sichtbereich ?? null,
        gueltigBis: new Date(Date.now() + INVITATION_VALID_HOURS * 3600_000),
      })
      .returning(),
  );
  const { tokenHash: _, ...invitation } = created!;
  return { einladung: invitation, token };
}

export async function loadOpenInvitation(db: Database, token: string): Promise<OpenInvitation | null> {
  const [e] = await db
    .select({
      rolle: invitationsTable.rolle,
      zeitraumVon: invitationsTable.zeitraumVon,
      zeitraumBis: invitationsTable.zeitraumBis,
      recht: invitationsTable.recht,
    })
    .from(invitationsTable)
    .where(redeemableInvitation(token));
  if (!e) return null;
  const { recht: permission, ...rest } = e;
  // Das Recht nur bei Mitarbeitern; die Seite der Einladung nennt es
  return permission ? { ...rest, recht: permission } : rest;
}

/** Löst die Einladung in derselben Anweisung ein, die sie prüft: zwei gleichzeitige Registrierungen bekommen sie nicht beide */
export async function redeemInvitation(db: Database, token: string, email: string): Promise<InvitedAccess | null> {
  const [e] = await withActor(db, "system:einladung", (tx) =>
    tx
      .update(invitationsTable)
      .set({ eingeloestAm: sql`now()`, eingeloestVon: email })
      .where(redeemableInvitation(token))
      .returning({
        rolle: invitationsTable.rolle,
        von: invitationsTable.zeitraumVon,
        bis: invitationsTable.zeitraumBis,
        recht: invitationsTable.recht,
        sichtbereich: invitationsTable.sichtbereich,
      }),
  );
  if (!e) return null;
  if (e.rolle === "mitarbeiter" && e.recht && e.sichtbereich)
    return { rolle: "mitarbeiter", recht: e.recht, sichtbereich: e.sichtbereich };
  if (e.rolle === "pruefer" && e.von && e.bis) return { rolle: "pruefer", zeitraum: { von: e.von, bis: e.bis } };
  return e.rolle === "steuerberatung" ? { rolle: "steuerberatung" } : null;
}

export async function withdrawInvitation(db: Database, id: string, actor: string): Promise<boolean> {
  const rows = await withActor(db, actor, (tx) =>
    tx
      .update(invitationsTable)
      .set({ zurueckgezogenAm: sql`now()` })
      .where(
        and(
          eq(invitationsTable.id, id),
          isNull(invitationsTable.eingeloestAm),
          isNull(invitationsTable.zurueckgezogenAm),
        ),
      )
      .returning({ id: invitationsTable.id }),
  );
  return rows.length > 0;
}

export async function listAccess(db: Database): Promise<Accesses> {
  const invitations = await db
    .select({
      id: invitationsTable.id,
      rolle: invitationsTable.rolle,
      zeitraumVon: invitationsTable.zeitraumVon,
      zeitraumBis: invitationsTable.zeitraumBis,
      recht: invitationsTable.recht,
      sichtbereich: invitationsTable.sichtbereich,
      erstelltAm: invitationsTable.erstelltAm,
      gueltigBis: invitationsTable.gueltigBis,
      eingeloestAm: invitationsTable.eingeloestAm,
      eingeloestVon: invitationsTable.eingeloestVon,
      zurueckgezogenAm: invitationsTable.zurueckgezogenAm,
    })
    .from(invitationsTable)
    .orderBy(desc(invitationsTable.erstelltAm));
  const accounts = await db
    .select({
      id: user.id,
      email: user.email,
      rolle: user.role,
      zeitraumVon: user.zeitraumVon,
      zeitraumBis: user.zeitraumBis,
      recht: user.recht,
      sichtbereich: user.sichtbereich,
      entzogenAm: user.entzogenAm,
      erstelltAm: user.createdAt,
      // Ob es ein Passwort zurückzusetzen gibt (nicht bei Konten nur über den OIDC-Anbieter)
      passwort: sql<boolean>`exists (select 1 from account a where a.user_id = "user"."id" and a.provider_id = 'credential' and a.password is not null)`,
    })
    .from(user)
    .orderBy(user.createdAt);
  return { einladungen: invitations, zugaenge: accounts };
}

/** Recht und Sichtbereich eines Mitarbeiters ändern; die Änderung steht mit Akteur im Audit-Log (Tabelle user) */
export async function updateEmployeeAccess(
  db: Database,
  id: string,
  { recht: permission, sichtbereich }: { recht: Permission; sichtbereich: Scope },
  actor: string,
): Promise<boolean> {
  const rows = await withActor(db, actor, (tx) =>
    tx
      .update(user)
      .set({ recht: permission, sichtbereich, updatedAt: sql`now()` })
      .where(and(eq(user.id, id), eq(user.role, "mitarbeiter"), isNull(user.entzogenAm)))
      .returning({ id: user.id }),
  );
  return rows.length > 0;
}

/**
 * Entzieht einen Zugang (nie den des Inhabers): Er bleibt mit seinem Namen im Protokoll stehen, seine Sitzungen enden,
 * und anmelden kann er sich nicht mehr (server/auth.ts)
 */
export async function revokeAccess(db: Database, id: string, actor: string): Promise<boolean> {
  return withActor(db, actor, async (tx) => {
    const rows = await tx
      .update(user)
      .set({ entzogenAm: sql`now()`, updatedAt: sql`now()` })
      .where(and(eq(user.id, id), ne(user.role, "inhaber"), isNull(user.entzogenAm)))
      .returning({ id: user.id });
    if (!rows.length) return false;
    await tx.delete(session).where(eq(session.userId, id));
    await tx.delete(passwordLinksTable).where(eq(passwordLinksTable.userId, id));
    return true;
  });
}

/** Rolle, Recht, Sichtbereich und ob entzogen, frisch aus der Datenbank (für jede Anfrage eines Zugangs) */
export async function loadAccess(db: Database, id: string) {
  const [z] = await db
    .select({ recht: user.recht, sichtbereich: user.sichtbereich, entzogenAm: user.entzogenAm })
    .from(user)
    .where(eq(user.id, id));
  return z ?? null;
}
