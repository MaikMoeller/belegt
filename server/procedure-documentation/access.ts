import { sql } from "drizzle-orm";
import { countLabel } from "../../shared/count.ts";
import type { Scope } from "../../shared/roles.ts";
import { listAccess } from "../access/invitations.ts";
import { loadTwoFactorPolicy, loadTwoFactorStates, type UserTwoFactorState } from "../access/two-factor.ts";
import { loadAccessLogSettings } from "../access-log/access-log.ts";
import type { Database } from "../db/client.ts";

const ROLE_LABELS: Record<string, string> = {
  inhaber: "Inhaber",
  steuerberatung: "Steuerberatung",
  pruefer: "Prüfer",
  mitarbeiter: "Mitarbeiter",
};

/** Der zweite Faktor eines Zugangs in Worten */
function describeTwoFactor(s: UserTwoFactorState | undefined): string {
  if (!s || (!s.totp && !s.passkeys)) return "ohne zweiten Faktor";
  const parts = [s.totp ? "TOTP" : "", s.passkeys ? `${s.passkeys} Passkey${s.passkeys > 1 ? "s" : ""}` : ""];
  return `zweiter Faktor: ${parts.filter(Boolean).join(" und ")}`;
}

/** Anmeldung und Pflicht zum zweiten Faktor */
async function describeSignIn(db: Database): Promise<string> {
  const requiredRoles = await loadTwoFactorPolicy(db);
  const roleNames = requiredRoles.map((r) => ROLE_LABELS[r]).join(", ");
  return [
    "Personen melden sich mit E-Mail-Adresse und Passwort an, als zweiten Faktor mit einem Code aus einer Authenticator-App (TOTP, mit einmal nutzbaren Backup-Codes) oder mit einem Passkey.",
    requiredRoles.length
      ? `Ein zweiter Faktor ist Pflicht für: ${roleNames}; ohne ihn landet der Zugang nach der Anmeldung auf seiner Einrichtung.`
      : "Ein zweiter Faktor ist für keine Rolle Pflicht.",
    "Wer sich über den angebundenen OpenID-Connect-Anbieter anmeldet, braucht in Belegt keinen eigenen zweiten Faktor; dafür ist der Anbieter zuständig. Den zweiten Faktor eines anderen Zugangs kann der Inhaber zurücksetzen; das steht mit Akteur im Protokoll.",
  ].join(" ");
}

const formatDate = (d: Date) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(d);

/** Ob Zugriffe protokolliert werden und wie lange die Einträge bleiben */
async function describeAccessLog(db: Database): Promise<string> {
  const { an, tage } = await loadAccessLogSettings(db);
  const deleted = `löscht Belegt nach ${countLabel(tage, "Tag", "Tagen")}`;
  const backup =
    "Die Sicherung durch den Backup-Container enthält diese Einträge nicht, andere Kopien der Datenbank können sie länger enthalten.";
  return an
    ? `Im Zugriffsprotokoll hält Belegt fest, wer ein Dokument öffnet, herunterlädt oder in ein Postfach zurücklegt; die Einträge ${deleted}. Es steht wegen der personenbezogenen Daten neben dem Protokoll der Änderungen und nicht in dessen Hash-Kette. Nur der Inhaber sieht es; Ein- und Ausschalten und die Frist stehen mit Akteur im Protokoll der Änderungen. ${backup}`
    : `Wer ein Dokument nur öffnet oder herunterlädt, hält Belegt nicht fest; das Zugriffsprotokoll ist ausgeschaltet. Einträge aus einer früheren Zeit ${deleted}. ${backup}`;
}

/** Anmeldung, zweiter Faktor und Zugriffsprotokoll für Abschnitt 6 */
export const describeSignInAndAccessLog = (db: Database): Promise<string[]> =>
  Promise.all([describeSignIn(db), describeAccessLog(db)]);

/** Der Sichtbereich eines Mitarbeiters in Worten, mit den heutigen Namen von Tags, Typen und Korrespondenten */
export function describeScope(b: Scope, names: Map<string, string>): string {
  const formatList = (ids: string[]) => ids.map((id) => `„${names.get(id) ?? "gelöscht"}“`).join(" oder ");
  const parts = [
    b.tags.length ? `Tag ${formatList(b.tags)}` : "",
    b.dokumenttypen.length ? `Dokumenttyp ${formatList(b.dokumenttypen)}` : "",
    b.korrespondenten.length ? `Korrespondent ${formatList(b.korrespondenten)}` : "",
  ].filter(Boolean);
  const mails = b.mailadressen?.length
    ? `Mails von oder an ${b.mailadressen.map((a) => `„${a}“`).join(" oder ")} mit ihren Anhängen`
    : "";
  if (b.nurEigeneMails)
    return [`sieht nur ${mails}`, b.ohneTags.length ? `außer mit Tag ${formatList(b.ohneTags)}` : ""]
      .filter(Boolean)
      .join(", ");
  return [
    parts.length ? `sieht Dokumente mit ${parts.join(" und ")}` : "sieht alle Dokumente",
    mails && `dazu ${mails}`,
    b.ohneTags.length ? `außer mit Tag ${formatList(b.ohneTags)}` : "",
    b.ohneOrdnung ? "dazu Dokumente ohne Tag, Typ und Korrespondent" : "",
  ]
    .filter(Boolean)
    .join(", ");
}

/** Die Zugänge für Abschnitt 6 der Verfahrensdokumentation, Mitarbeiter mit Recht und Sichtbereich */
export async function describeAccess(db: Database): Promise<string[]> {
  const [{ zugaenge: accessEntries }, names] = await Promise.all([
    listAccess(db),
    db.execute<{ id: string; name: string }>(sql`
      select id::text, name from tags union all select id::text, name from dokumenttypen
      union all select id::text, name from korrespondenten`),
  ]);
  const name = new Map([...names].map((n) => [n.id, n.name]));
  const twoFactor = await loadTwoFactorStates(
    db,
    accessEntries.map((u) => u.id),
  );
  return accessEntries.map((u) =>
    [
      `${u.email}: ${ROLE_LABELS[u.rolle] ?? u.rolle}`,
      u.zeitraumVon && u.zeitraumBis ? `Zeitraum ${u.zeitraumVon} bis ${u.zeitraumBis}` : "",
      u.rolle === "mitarbeiter" && u.recht ? (u.recht === "bearbeiten" ? "liest und bearbeitet" : "liest") : "",
      u.rolle === "mitarbeiter" && u.sichtbereich ? describeScope(u.sichtbereich, name) : "",
      `seit ${formatDate(new Date(u.erstelltAm))}`,
      u.entzogenAm ? `entzogen am ${formatDate(new Date(u.entzogenAm))}` : "",
      describeTwoFactor(twoFactor.get(u.id)),
    ]
      .filter(Boolean)
      .join(", "),
  );
}
