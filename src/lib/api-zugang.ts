import type {
  AccessesWithTwoFactor,
  ApiToken as ApiTokenRow,
  Me,
  NewApiToken,
  NewInvitation,
  OpenInvitation,
  PasswordResetLink,
  Status,
} from "../../shared/api/access.ts";
import type { LinkedAccount, Redirect, SignIn } from "../../shared/api/account.ts";
import type { Serialized } from "../../shared/api/serialized.ts";
import type { Permission, Scope } from "../../shared/roles.ts";
import { geteilteVerwerfen } from "../pwa/teilen.ts";
import { aufruf, json } from "./api-aufruf.ts";

/* Anmelden, Einrichten, Einladungen, Zugänge und API-Tokens (docs/api.md) */

export type Ich = Me;

/** Eine Einladung: Steuerberatung, Prüfer mit Zeitraum oder Mitarbeiter mit Recht und Sichtbereich */
export type NeuerZugang =
  | { rolle: "steuerberatung" }
  | { rolle: "pruefer"; zeitraum: { von: string; bis: string } }
  | { rolle: "mitarbeiter"; recht: Permission; sichtbereich: Scope };

export type Zugaenge = Serialized<AccessesWithTwoFactor>;
export type ApiToken = Serialized<ApiTokenRow>;

export const zugangApi = {
  status: () => aufruf<Status>("/api/status"),
  /** Anmelden über den OIDC-Anbieter; stumm: prompt=none, ohne Rückfrage beim Anbieter (im Frame) */
  anmeldenMitAnbieter: async (ziel: string, stumm = false) => {
    const { url } = await aufruf<Redirect>(
      "/api/auth/sign-in/social",
      json({
        provider: "oidc",
        callbackURL: ziel,
        errorCallbackURL: "/anmelden",
        ...(stumm ? { additionalParams: { prompt: "none" } } : {}),
      }),
    );
    window.location.assign(url);
  },
  /** Das angemeldete Konto mit dem OIDC-Anbieter verbinden */
  verbindenMitAnbieter: async () => {
    const { url } = await aufruf<Redirect>(
      "/api/auth/link-social",
      json({ provider: "oidc", callbackURL: window.location.pathname, errorCallbackURL: window.location.pathname }),
    );
    window.location.assign(url);
  },
  konten: () => aufruf<LinkedAccount[]>("/api/auth/list-accounts"),
  ich: () => aufruf<Ich>("/api/ich"),
  einrichten: (email: string, passwort: string, code: string) =>
    aufruf<unknown>("/api/auth/sign-up/email", {
      ...json({ email, password: passwort, name: email }),
      headers: { "content-type": "application/json", "x-belegt-einrichtungscode": code },
    }),
  einladung: (token: string) => aufruf<OpenInvitation>(`/api/einladung/${encodeURIComponent(token)}`),
  einladungAnnehmen: (token: string, email: string, passwort: string) =>
    aufruf<unknown>("/api/auth/sign-up/email", {
      ...json({ email, password: passwort, name: email }),
      headers: { "content-type": "application/json", "x-belegt-einladung": token },
    }),
  zugaenge: () => aufruf<Zugaenge>("/api/zugaenge"),
  einladen: (zugang: NeuerZugang) => aufruf<Serialized<NewInvitation>>("/api/einladungen", json(zugang)),
  mitarbeiterAendern: (id: string, recht: Permission, sichtbereich: Scope) =>
    aufruf<unknown>(`/api/zugaenge/${encodeURIComponent(id)}`, { ...json({ recht, sichtbereich }), method: "PATCH" }),
  entziehen: (id: string) => aufruf<unknown>(`/api/zugaenge/${encodeURIComponent(id)}/entziehen`, { method: "POST" }),
  /** Die Antwort nennt den Pfad des Links einmal */
  passwortZuruecksetzen: (id: string) =>
    aufruf<PasswordResetLink>(`/api/zugaenge/${encodeURIComponent(id)}/passwort-zuruecksetzen`, { method: "POST" }),
  passwortSetzen: (token: string, passwort: string) =>
    aufruf<unknown>(`/api/passwort/${encodeURIComponent(token)}`, json({ passwort })),
  zurueckziehen: (id: string) => aufruf<unknown>(`/api/einladungen/${id}/zurueckziehen`, { method: "POST" }),
  /** Mit zweitem Faktor kommt statt der Sitzung { twoFactorRedirect: true } */
  anmelden: (email: string, passwort: string) =>
    aufruf<SignIn>("/api/auth/sign-in/email", json({ email, password: passwort })),
  // Geteilte Dateien, die noch nicht hochgeladen sind, bleiben nach dem Abmelden nicht im Browser
  abmelden: async () => {
    await geteilteVerwerfen();
    return aufruf<unknown>("/api/auth/sign-out", json({}));
  },
  tokens: () => aufruf<ApiToken[]>("/api/tokens"),
  tokenAnlegen: (name: string, recht: ApiToken["recht"]) =>
    aufruf<Serialized<NewApiToken>>("/api/tokens", json({ name, recht })),
  tokenWiderrufen: (id: string) => aufruf<unknown>(`/api/tokens/${id}/widerrufen`, { method: "POST" }),
};
