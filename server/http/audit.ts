import type { Audit, ChainState } from "../../shared/api/operations.ts";
import { intersectDateRanges } from "../access/auditor-permissions.ts";
import { checkChain, latestChainCheck } from "../audit/chain.ts";
import { auditReport } from "../audit/report.ts";
import { sharedCheck } from "../audit/shared-check.ts";
import { checkFiles } from "../documents/check-files.ts";
import { exportZ3 } from "../export/z3.ts";
import { buildProcedureDocumentation } from "../procedure-documentation/procedure-documentation.ts";
import {
  loadSettings as einstellungenLaden,
  saveSettings as einstellungenSpeichern,
  SettingsInput,
} from "../settings/settings.ts";
import { listTimestamps, loadTimestampToken } from "../timestamps/timestamps.ts";
import { accessReporter } from "./access-log.ts";

import { type App, type AppEnvironment, akteur, DateRangeInput, Id, isOwner, VERSION } from "./common.ts";

export function auditRoutes(app: App, environment: AppEnvironment) {
  // Angaben zum Betrieb: lesen dürfen Inhaber und Steuerberatung, ändern nur der Inhaber
  app.get("/api/einstellungen", async (c) => c.json(await einstellungenLaden(environment.db)));

  app.post("/api/einstellungen", async (c) => {
    const input = SettingsInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ fehler: "Ungültige Angaben", details: input.error.issues }, 400);
    return c.json(await einstellungenSpeichern(environment.db, input.data, akteur(c.get("nutzer"))));
  });

  app.get("/api/verfahrensdoku", async (c) =>
    c.json(
      await buildProcedureDocumentation(environment.db, {
        pollIntervalMinutes: environment.pollIntervalMinutes ?? 5,
        version: VERSION,
        objectLock: environment.objectLock ?? false,
        s3Encrypted: environment.s3Encrypted ?? false,
        aiModel: environment.aiModel && { model: environment.aiModel.model, host: environment.aiModel.host },
        inboxFolder: environment.inboxFolder ?? false,
        separatorSheetCode: environment.separatorSheetCode,
        invoiceValidation: environment.invoiceValidation ?? false,
        emailNotifications: !!environment.mail,
      }),
    ),
  );

  app.get("/api/export", async (c) => {
    const dateRange = DateRangeInput.safeParse({ von: c.req.query("von"), bis: c.req.query("bis") });
    if (!dateRange.success || dateRange.data.von > dateRange.data.bis)
      return c.json({ fehler: "Zeitraum mit von und bis (JJJJ-MM-TT) angeben" }, 400);
    // Der Prüfer bekommt nur den Teil, der in seinem Zeitraum liegt
    const allowedRange = c.get("nutzer").zeitraum;
    const requestedRange = allowedRange ? intersectDateRanges(dateRange.data, allowedRange) : dateRange.data;
    if (!requestedRange) return c.json({ fehler: "Der Zeitraum liegt außerhalb der Freigabe" }, 403);
    // Für den Prüfer nur die Einträge des Audit-Logs zu Dokumenten seiner Freigabe
    const stream = await exportZ3(environment, requestedRange, {
      onlyPeriodDocuments: !!allowedRange,
      mailboxes: isOwner(c.get("nutzer")),
      onDocuments: accessReporter(c, environment.db, "z3"),
    });
    return c.body(stream, 200, {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="belegt-z3-${requestedRange.von}-${requestedRange.bis}.zip"`,
      "X-Content-Type-Options": "nosniff",
    });
  });

  app.get("/api/zeitstempel", async (c) => c.json(await listTimestamps(environment.db)));

  app.get("/api/zeitstempel/:id/token", async (c) => {
    const id = Id.safeParse(c.req.param("id"));
    const z = id.success ? await loadTimestampToken(environment.db, id.data) : null;
    if (!z) return c.json({ fehler: "Nicht gefunden" }, 404);
    // Prüfen etwa mit: openssl ts -verify -token_in -in <Datei> -digest <hash> -CAfile <Zertifikat des Dienstes>
    return c.body(new Uint8Array(z.token), 200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="zeitstempel-${z.seq}.tst"`,
      "X-Content-Type-Options": "nosniff",
    });
  });

  // Der letzte gespeicherte Lauf der Prüfung von Kette, Kopf und Siegeln für die Startseite, mit dem neuesten
  // Zeitstempel (server/audit/chain.ts); prüfen lässt erneut nur der Inhaber mit seiner Sitzung
  app.get("/api/kette", async (c) => {
    const [run, [timestamp]] = await Promise.all([latestChainCheck(environment.db), listTimestamps(environment.db)]);
    return c.json({
      lauf: run,
      zeitstempel: timestamp
        ? { seq: timestamp.seq, zeit: timestamp.zeit.toISOString(), dienst: timestamp.dienst }
        : null,
    } satisfies ChainState);
  });

  app.post("/api/kette/pruefen", async (c) => {
    const user = c.get("nutzer");
    if (user.role !== "inhaber" || user.token) return c.json({ fehler: "Nur für den Inhaber" }, 403);
    const run = await checkChain(environment.db, akteur(user));
    return run
      ? c.json(run, 201)
      : c.json({ fehler: "Die Kette wird gerade geprüft; gleich steht das Ergebnis hier" }, 409);
  });

  app.get("/api/pruefung", async (c) => {
    // Der Bericht vor den Befunden: sein Prüfwert ist der Stand, den die Prüfung danach bestätigt
    const report = await auditReport(environment.db);
    const findings = await sharedCheck(environment.db);
    // ?dateien=1 liest zusätzlich jede Datei und vergleicht sie mit ihrem Hash
    if (c.req.query("dateien") === "1") {
      const files = await checkFiles(environment);
      const allFindings = [...findings, ...files.befunde];
      return c.json({
        ok: allFindings.length === 0,
        befunde: allFindings,
        dateienGeprueft: files.geprueft,
        // Die Namen sind Hashes, auch von Dokumenten außerhalb der Freigabe eines Prüfers
        ohneDokument: c.get("nutzer").zeitraum ? undefined : files.ohneDokument,
        bericht: report,
      } satisfies Audit);
    }
    return c.json({ ok: findings.length === 0, befunde: findings, bericht: report } satisfies Audit);
  });
}
