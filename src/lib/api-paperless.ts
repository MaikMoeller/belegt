import type { Ok } from "../../shared/api/organization.ts";
import type {
  ImportError,
  ImportMapping,
  ImportRun,
  ImportStatus,
  ImportTargetKind,
  NewImportRun,
  PaperlessSource,
} from "../../shared/api/paperless.ts";
import type { Serialized } from "../../shared/api/serialized.ts";
import { aufruf, json } from "./api-aufruf.ts";

/* Umzug aus Paperless-ngx: Quellen mit API-Token, Upload eines Exports, Läufe und Zuordnungen (docs/umzug.md) */

export type PaperlessQuelle = Serialized<PaperlessSource>;
export type { ImportStatus };
export type ImportLauf = Serialized<ImportRun>;
export type NeuerImportLauf = Serialized<NewImportRun>;
export type ImportFehler = ImportError;
export type ZielArt = ImportTargetKind;
export type ImportZuordnung = Serialized<ImportMapping>;

export const paperlessApi = {
  paperlessQuellen: () => aufruf<PaperlessQuelle[]>("/api/paperless/quellen"),
  paperlessQuelleAnlegen: (q: { name: string; url: string; token: string }) =>
    aufruf<PaperlessQuelle>("/api/paperless/quellen", json(q)),
  paperlessStarten: (id: string) => aufruf<NeuerImportLauf>(`/api/paperless/quellen/${id}/starten`, { method: "POST" }),
  paperlessExport: (datei: File) =>
    aufruf<NeuerImportLauf>(`/api/paperless/export?name=${encodeURIComponent(datei.name)}`, {
      method: "POST",
      headers: { "content-type": "application/zip" },
      body: datei,
    }),
  importe: () => aufruf<ImportLauf[]>("/api/paperless/importe"),
  importFehler: (id: string) => aufruf<ImportFehler[]>(`/api/paperless/importe/${id}/fehler`),
  importAbbrechen: (id: string) => aufruf<Ok>(`/api/paperless/importe/${id}/abbrechen`, { method: "POST" }),
  zuordnungen: () => aufruf<ImportZuordnung[]>("/api/paperless/zuordnungen"),
  zuordnungAnlegen: (z: Pick<ImportZuordnung, "art" | "name" | "zielArt">) =>
    aufruf<ImportZuordnung>("/api/paperless/zuordnungen", json(z)),
  zuordnungLoeschen: (id: string) => aufruf<Ok>(`/api/paperless/zuordnungen/${id}`, { method: "DELETE" }),
};
