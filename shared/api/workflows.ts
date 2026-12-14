import type { workflows } from "../../server/db/schema.ts";
import type { RetentionKind } from "../retention.ts";
import type { WorkflowConditions } from "../workflows.ts";

/* Antworten zu Workflows, ihren Läufen und Weitergaben (docs/workflows.md); die Eingaben prüft server/workflows/ */

export type WorkflowAction =
  | { art: "tagsHinzu"; tags: string[] }
  | { art: "tagsWeg"; tags: string[] }
  | { art: "dokumenttyp"; dokumenttyp: string }
  | { art: "korrespondent"; korrespondent: string }
  | { art: "feld"; feldId: string; wert: unknown }
  | {
      art: "einordnen";
      /** Art der Aufbewahrung; bestimmt die Frist */
      als: RetentionKind;
      /** Tag der Entstehung: der des Eingangs oder das Datum einer erkannten E-Rechnung (sonst Eingang) */
      entstanden: "eingang" | "erechnung";
      freiwilligBis?: string;
      titel?: string;
      korrespondent?: string;
      /** Der Inhaber hat ausdrücklich gewählt, dass dieser Workflow ohne Bestätigung einordnet */
      ausdruecklich: true;
    }
  | { art: "webhook" }
  | { art: "notiz"; text: string }
  | {
      art: "senden";
      url: string;
      dateifeld: string;
      /** wert nur beim Anlegen; die Schnittstelle liefert stattdessen gesetzt */
      kopfzeile?: { name: string; wert?: string; gesetzt?: true };
      felder: { name: string; wert: string }[];
    };

export type Workflow = Omit<typeof workflows.$inferSelect, "bedingungen" | "aktionen"> & {
  bedingungen: WorkflowConditions;
  aktionen: WorkflowAction[];
};

/** Ein Lauf eines Workflows an einem Dokument */
export interface WorkflowRun {
  id: string;
  workflowId: string;
  workflowName: string;
  dokumentId: string;
  asn: number;
  dateiname: string | null;
  ausloeser: string;
  ergebnis: "ausgefuehrt" | "trifft_nicht" | "angehalten" | "fehler";
  aktionen: unknown;
  fehler: string | null;
  zeitpunkt: string;
}

/** Was die Aktion „Original an Adresse senden“ mit einem Dokument getan hat */
export interface Forwarding {
  id: string;
  workflowName: string;
  /** Host der Adresse, solange es den Workflow gibt */
  ziel: string | null;
  stand: "offen" | "gesendet" | "fehlgeschlagen" | "entfallen";
  versuche: number;
  letzterVersuch: string | null;
  naechsterVersuch: string | null;
  httpStatus: number | null;
  fehler: string | null;
  gesendetAm: string | null;
}
