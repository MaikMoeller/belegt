import { isNameTaken } from "../archive-views/archive-views.ts";
import { loadDocument } from "../documents/documents.ts";
import { listForwardings } from "../forwarding/forwarding.ts";
import { isConflictError } from "../organization/catalog.ts";
import {
  createWorkflow,
  deleteWorkflow,
  listWorkflowRuns,
  listWorkflows,
  setWorkflowEnabled,
  setWorkflowOrder,
  WorkflowInput,
  WorkflowOrderInput,
} from "../workflows/workflows.ts";

import { type App, type AppEnvironment, akteur, Id } from "./common.ts";

/*
 * Workflows (server/workflows/): lesen Inhaber und Steuerberatung, ändern nur der Inhaber (die Rolle prüft
 * server/http/zugang.ts für alle schreibenden Aufrufe), der Prüfer und Programme mit Token gar nicht.
 */
export function workflowRoutes(app: App, environment: AppEnvironment) {
  app.get("/api/workflows", async (c) => c.json(await listWorkflows(environment.db)));

  app.get("/api/workflows/laeufe", async (c) =>
    c.json(await listWorkflowRuns(environment.db, { limit: 50, includeAll: c.req.query("alle") === "1" })),
  );

  app.post("/api/workflows", async (c) => {
    const input = WorkflowInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ fehler: "Ungültiger Workflow", details: input.error.issues }, 400);
    try {
      return c.json(
        await createWorkflow(environment.db, input.data, akteur(c.get("nutzer")), environment.encryptionKey),
        201,
      );
    } catch (err) {
      if (err instanceof Error && "missingEncryptionKey" in err)
        return c.json({ fehler: "Ohne BELEGT_SCHLUESSEL lässt sich keine Kopfzeile speichern" }, 503);
      if (isNameTaken(err)) return c.json({ fehler: "Einen Workflow mit diesem Namen gibt es schon" }, 409);
      if (!isConflictError(err)) throw err;
      return c.json({ fehler: err.message }, "ungueltig" in err ? 400 : 409);
    }
  });

  /** Was die Aktion „Original an Adresse senden“ mit einem Dokument getan hat (server/forwarding/) */
  app.get("/api/dokumente/:id/weitergaben", async (c) => {
    const id = Id.safeParse(c.req.param("id"));
    const document = id.success ? await loadDocument(environment.db, id.data) : null;
    if (!document) return c.json({ fehler: "Nicht gefunden" }, 404);
    return c.json(await listForwardings(environment.db, document.id));
  });

  app.post("/api/workflows/reihenfolge", async (c) => {
    const input = WorkflowOrderInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ fehler: "ids angeben" }, 400);
    const ok = await setWorkflowOrder(environment.db, input.data.ids, akteur(c.get("nutzer")));
    return ok ? c.json({ ok: true }) : c.json({ fehler: "Unbekannter Workflow" }, 404);
  });

  app.post("/api/workflows/:id/:schalter{aktivieren|deaktivieren}", async (c) => {
    const id = Id.safeParse(c.req.param("id"));
    const enabled = c.req.param("schalter") === "aktivieren";
    const w = id.success ? await setWorkflowEnabled(environment.db, id.data, enabled, akteur(c.get("nutzer"))) : null;
    return w ? c.json(w) : c.json({ fehler: "Nicht gefunden" }, 404);
  });

  app.delete("/api/workflows/:id", async (c) => {
    const id = Id.safeParse(c.req.param("id"));
    const ok = id.success && (await deleteWorkflow(environment.db, id.data, akteur(c.get("nutzer"))));
    return ok ? c.json({ ok: true }) : c.json({ fehler: "Nicht gefunden" }, 404);
  });
}
