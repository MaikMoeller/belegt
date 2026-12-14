import type { Ok } from "../../shared/api/organization.ts";
import type { SavedView, Start as StartAnswer, StartTiles } from "../../shared/api/start.ts";
import { aufruf, json } from "./api-aufruf.ts";

/* Gespeicherte Ansichten des Archivs und die Startseite (docs/api.md); die Antworttypen kommen aus shared/api/start.ts */

export type GespeicherteAnsicht = SavedView;
/** Zahlen der Startseite; ohne die optionalen Teile für den Prüfer (server/start/start.ts) */
export type Start = StartAnswer;

export const alltagApi = {
  start: () => aufruf<Start>("/api/start"),
  startKacheln: () => aufruf<StartTiles>("/api/start/kacheln"),
  startKachelnSetzen: (ansichten: string[]) =>
    aufruf<StartTiles>("/api/start/kacheln", { ...json({ ansichten }), method: "PUT" }),
  ansichten: () => aufruf<GespeicherteAnsicht[]>("/api/ansichten"),
  ansichtAnlegen: (a: { name: string; parameter: Record<string, string>; fuerAlle: boolean }) =>
    aufruf<GespeicherteAnsicht>("/api/ansichten", json(a)),
  ansichtAendern: (id: string, a: { name?: string; parameter?: Record<string, string>; fuerAlle?: boolean }) =>
    aufruf<GespeicherteAnsicht>(`/api/ansichten/${id}`, { ...json(a), method: "PATCH" }),
  ansichtLoeschen: (id: string) => aufruf<Ok>(`/api/ansichten/${id}`, { method: "DELETE" }),
  ansichtenOrdnen: (ids: string[]) => aufruf<Ok>("/api/ansichten/reihenfolge", json({ ids })),
};
