import type { Ok } from "../../shared/api/organization.ts";
import type { Serialized } from "../../shared/api/serialized.ts";
import type {
  Forwarding,
  Workflow as SharedWorkflow,
  WorkflowAction,
  WorkflowRun,
} from "../../shared/api/workflows.ts";
import type { WORKFLOW_SOURCES, WorkflowConditions, WorkflowTrigger } from "../../shared/workflows.ts";
import { aufruf, json } from "./api-aufruf.ts";

/* Workflows: Auslöser, Bedingungen, Aktionen und ihre Läufe (docs/workflows.md) */

export type Ausloeser = WorkflowTrigger;
export type WorkflowQuelle = (typeof WORKFLOW_SOURCES)[number];
export type WorkflowBedingungen = WorkflowConditions;
export type WorkflowAktion = WorkflowAction;
export type Weitergabe = Forwarding;
export type Workflow = Serialized<SharedWorkflow>;
export type WorkflowLauf = WorkflowRun;

export const workflowsApi = {
  workflows: () => aufruf<Workflow[]>("/api/workflows"),
  workflowAnlegen: (w: Omit<Workflow, "id" | "reihenfolge" | "aktiv" | "erstelltAm">) =>
    aufruf<Workflow>("/api/workflows", json(w)),
  workflowSchalten: (id: string, aktiv: boolean) =>
    aufruf<Workflow>(`/api/workflows/${id}/${aktiv ? "aktivieren" : "deaktivieren"}`, { method: "POST" }),
  workflowLoeschen: (id: string) => aufruf<Ok>(`/api/workflows/${id}`, { method: "DELETE" }),
  workflowsOrdnen: (ids: string[]) => aufruf<Ok>("/api/workflows/reihenfolge", json({ ids })),
  workflowLaeufe: () => aufruf<WorkflowLauf[]>("/api/workflows/laeufe"),
  weitergaben: (dokumentId: string) => aufruf<Weitergabe[]>(`/api/dokumente/${dokumentId}/weitergaben`),
};
