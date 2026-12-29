import { and, eq, sql } from "drizzle-orm";
import type { Forwarding } from "../../shared/api/workflows.ts";
import { recordAccesses } from "../access-log/access-log.ts";
import { decrypt } from "../crypto.ts";
import { withActor } from "../db/actor.ts";
import { forwardingsTable, workflowSecretsTable, workflows } from "../db/schema.ts";
import type { DocumentEnvironment } from "../documents/documents.ts";
import { originalWithheld, WITHHELD } from "../mail/original-access.ts";
import type { WorkflowActionInput } from "../workflows/workflows.ts";

/*
 * Workflow-Aktion „Original an Adresse senden“ (docs/workflows.md#original-an-adresse-senden): Der Workflow merkt die
 * Weitergabe vor (server/workflows/execute.ts), der Worker sendet das Original als multipart/form-data mit
 * Wiederholung. Erfolg ist eine Antwort 2xx; einer Weiterleitung folgt er nicht (wie die Webhooks,
 * server/webhooks/webhooks.ts: nur http und https, redirect manual, Zeitlimit), damit eine Antwort des Empfängers das
 * Original nicht an eine andere Adresse lenkt. Je Dokument und Aktion höchstens ein erfolgreicher Versand: eine Zeile in
 * weitergaben, die Postgres nach dem Erfolg festhält. Der Wert der Kopfzeile steht nie in Log, Audit-Log oder Fehler.
 */

type SendAction = Extract<WorkflowActionInput, { art: "senden" }>;
export type FetchRequest = (url: string, init: RequestInit) => Promise<Response>;

export const FORWARDING_ACTOR = "system:weitergabe";

/** Minuten bis zum nächsten Versuch nach dem n-ten Fehlschlag; danach gibt Belegt auf (zusammen etwa zwei Tage) */
export const RETRY_DELAYS_MINUTES = [1, 5, 15, 60, 180, 360, 720, 1440];

/**
 * Ob ein erneuter Versuch etwas ändern kann: ohne Antwort, bei Zeitüberschreitung, „zu früh“, zu vielen Anfragen und
 * Fehlern des Empfängers ja; eine Weiterleitung oder eine Ablehnung der Anfrage (4xx) bleibt, wie sie ist
 */
export const isRetryableStatus = (status: number | null) =>
  status === null || status === 408 || status === 425 || status === 429 || status >= 500;

/** Was ein Platzhalter einsetzen kann */
export interface DocumentMetadata {
  id: string;
  asn: number;
  dateiname: string | null;
  titel: string | null;
  /** Tag der Entstehung aus der Einordnung, sonst der des Eingangs (JJJJ-MM-TT) */
  datum: string;
  eingang: string;
  art: string | null;
  korrespondent: string | null;
  dokumenttyp: string | null;
  url: string;
}

/** {titel}, {asn}, {datum} … durch die Angaben des Dokuments ersetzen; Unbekanntes bleibt stehen */
export function replacePlaceholders(text: string, a: DocumentMetadata): string {
  const values: Record<string, string> = {
    id: a.id,
    asn: String(a.asn),
    dateiname: a.dateiname ?? "",
    titel: a.titel ?? a.dateiname ?? "",
    datum: a.datum,
    eingang: a.eingang,
    art: a.art ?? "",
    korrespondent: a.korrespondent ?? "",
    dokumenttyp: a.dokumenttyp ?? "",
    url: a.url,
  };
  return text.replace(/\{([a-z]+)\}/g, (placeholder, name: string) => values[name] ?? placeholder);
}

async function loadDocumentMetadata(db: DocumentEnvironment["db"], documentId: string, baseUrl: string) {
  const [row] = await db.execute<{
    id: string;
    sha256: string;
    asn: string;
    dateiname: string | null;
    titel: string | null;
    entstanden: string | null;
    eingang: string;
    art: string | null;
    korrespondent: string | null;
    dokumenttyp: string | null;
    geloescht: boolean;
    mime_type: string;
  }>(sql`
    select d.id, d.sha256, d.mime_type, a.nummer as asn, d.dateiname, e.titel, e.entstanden::text as entstanden, e.art,
           (d.eingegangen_am at time zone 'Europe/Berlin')::date::text as eingang,
           (select k.name from dokument_korrespondenten dk join korrespondenten k on k.id = dk.korrespondent_id
             where dk.dokument_id = d.id) as korrespondent,
           (select ty.name from dokument_dokumenttypen dd join dokumenttypen ty on ty.id = dd.dokumenttyp_id
             where dd.dokument_id = d.id) as dokumenttyp,
           exists (select 1 from loeschungen l where l.dokument_id = d.id and l.bestaetigt_am is not null) as geloescht
      from dokumente d join archivnummern a on a.dokument_id = d.id
      left join lateral (select * from einordnungen x where x.dokument_id = d.id
                          order by x.erstellt_am desc, x.id desc limit 1) e on true
     where d.id = ${documentId}`);
  if (!row) return null;
  return {
    sha256: row.sha256,
    geloescht: row.geloescht,
    mimeType: row.mime_type,
    angaben: {
      id: row.id,
      asn: Number(row.asn),
      dateiname: row.dateiname,
      titel: row.titel,
      datum: row.entstanden ?? row.eingang,
      eingang: row.eingang,
      art: row.art,
      korrespondent: row.korrespondent,
      dokumenttyp: row.dokumenttyp,
      url: new URL(`/dokumente/${row.id}`, baseUrl).href,
    } satisfies DocumentMetadata,
  };
}

/** Die Anfrage: das Original im Dateifeld, die festen Felder mit eingesetzten Platzhaltern, die Kopfzeile */
export function buildForwardingRequest(
  action: SendAction,
  bytes: Uint8Array,
  a: DocumentMetadata,
  headerValue: string | null,
): { url: string; init: RequestInit } {
  const form = new FormData();
  for (const field of action.felder) form.append(field.name, replacePlaceholders(field.wert, a));
  form.append(action.dateifeld, new File([new Uint8Array(bytes)], a.dateiname ?? `ASN-${a.asn}`));
  const headers: Record<string, string> = {};
  if (action.kopfzeile && headerValue) headers[action.kopfzeile.name] = headerValue;
  return { url: action.url, init: { method: "POST", body: form, headers, redirect: "manual" } };
}

/** Meldung eines Fehlers ohne Anfrage oder Kopfzeilen, gekürzt */
const errorMessage = (err: unknown) =>
  (err instanceof Error ? `${err.name === "TimeoutError" ? "Zeitüberschreitung: " : ""}${err.message}` : "Fehler")
    .split("\n")[0]!
    .slice(0, 300);

/**
 * Die nächste fällige Weitergabe holen und vormerken, damit ein zweiter Worker sie nicht zugleich sendet. Immer nur eine:
 * Die Vormerkung muss länger halten als das Senden selbst (Zeitlimit und Laden der Datei, dafür fünf Minuten mehr); für
 * einen ganzen Stapel liefe sie ab, während die letzte noch auf ihre Antwort wartet.
 */
async function claimNextForwarding(db: DocumentEnvironment["db"], timeoutMs: number) {
  return withActor(db, FORWARDING_ACTOR, async (tx) => {
    const [row] = await tx.execute<{
      id: string;
      workflow_id: string;
      position: number;
      dokument_id: string;
      versuche: number;
    }>(sql`
      select id, workflow_id, position, dokument_id, versuche from weitergaben
       where stand = 'offen' and naechster_versuch <= now()
       order by naechster_versuch, id limit 1 for update skip locked`);
    if (!row) return null;
    const seconds = Math.ceil(timeoutMs / 1000) + 300;
    await tx
      .update(forwardingsTable)
      .set({ naechsterVersuch: sql`now() + make_interval(secs => ${seconds})` })
      .where(eq(forwardingsTable.id, row.id));
    return row;
  });
}

async function updateForwarding(
  db: DocumentEnvironment["db"],
  id: string,
  values: Partial<typeof forwardingsTable.$inferInsert>,
) {
  await withActor(db, FORWARDING_ACTOR, (tx) =>
    tx.update(forwardingsTable).set(values).where(eq(forwardingsTable.id, id)),
  );
}

/** Der Wert der Kopfzeile einer Aktion, entschlüsselt; null ohne */
async function loadHeaderValue(db: DocumentEnvironment["db"], key: Buffer, workflowId: string, position: number) {
  const [secret] = await db
    .select({ ciphertext: workflowSecretsTable.ciphertext })
    .from(workflowSecretsTable)
    .where(and(eq(workflowSecretsTable.workflowId, workflowId), eq(workflowSecretsTable.position, position)));
  return secret ? decrypt(key, secret.ciphertext).toString() : null;
}

/**
 * Ein Lauf über die fälligen Weitergaben: senden, Ergebnis festhalten, bei einem vorübergehenden Fehler später wieder
 * (RETRY_DELAYS_MINUTES), sonst aufgeben. Gelöschte Dokumente, gelöschte Workflows und Journalberichte
 * entfallen.
 */
export async function sendPendingForwardings(
  { db, speicher: storage }: DocumentEnvironment,
  {
    schluessel: key,
    basisUrl: baseUrl,
    abfragen: fetchRequest = fetch,
    stapel: batchSize = 10,
    zeitlimit: timeoutMs = 60_000,
  }: { schluessel: Buffer; basisUrl: string; abfragen?: FetchRequest; stapel?: number; zeitlimit?: number },
): Promise<{ gesendet: number; fehler: number }> {
  let sent = 0;
  let failed = 0;
  for (let i = 0; i < batchSize; i++) {
    const forwarding = await claimNextForwarding(db, timeoutMs);
    if (!forwarding) break;
    const [workflow] = await db.select().from(workflows).where(eq(workflows.id, forwarding.workflow_id));
    const action = (workflow?.aktionen as WorkflowActionInput[] | undefined)?.[forwarding.position];
    const document = await loadDocumentMetadata(db, forwarding.dokument_id, baseUrl);
    if (!workflow || action?.art !== "senden" || !document || document.geloescht) {
      await updateForwarding(db, forwarding.id, {
        stand: "entfallen",
        fehler: !document || document.geloescht ? "Dokument gelöscht" : "Workflow gelöscht",
      });
      continue;
    }
    const attempts = forwarding.versuche + 1;
    let status: number | null = null;
    let text: string | null = null;
    try {
      const load = async () => new Uint8Array(await storage.laden(document.sha256));
      // Blindkopien bekommt ein Programm nie (docs/mitarbeiter-mails.md)
      const withheld = await originalWithheld(db, { ...document.angaben, mimeType: document.mimeType }, null, load);
      if (withheld) {
        await updateForwarding(db, forwarding.id, { stand: "entfallen", fehler: WITHHELD[withheld] });
        continue;
      }
      const bytes = await load();
      const headerValue = await loadHeaderValue(db, key, workflow.id, forwarding.position);
      const { url, init } = buildForwardingRequest(action, bytes, document.angaben, headerValue);
      await recordAccesses(db, { weitergabeId: forwarding.id }, "workflow", [forwarding.dokument_id]);
      const res = await fetchRequest(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      status = res.status;
      await res.body?.cancel().catch(() => {});
      if (res.ok) {
        await updateForwarding(db, forwarding.id, {
          stand: "gesendet",
          versuche: attempts,
          letzterVersuch: new Date(),
          httpStatus: status,
          fehler: null,
          gesendetAm: new Date(),
        });
        sent++;
        continue;
      }
      text = status >= 300 && status < 400 ? `Weiterleitung (${status}), nicht gefolgt` : `Antwort ${status}`;
    } catch (err) {
      text = errorMessage(err);
    }
    failed++;
    const retry = isRetryableStatus(status) && attempts <= RETRY_DELAYS_MINUTES.length;
    await updateForwarding(db, forwarding.id, {
      stand: retry ? "offen" : "fehlgeschlagen",
      versuche: attempts,
      letzterVersuch: new Date(),
      httpStatus: status,
      fehler: text,
      ...(retry ? { naechsterVersuch: new Date(Date.now() + RETRY_DELAYS_MINUTES[attempts - 1]! * 60_000) } : {}),
    });
  }
  return { gesendet: sent, fehler: failed };
}

export type Weitergabe = Forwarding;

/** Die Weitergaben eines Dokuments, älteste zuerst */
export async function listForwardings(db: DocumentEnvironment["db"], documentId: string): Promise<Weitergabe[]> {
  const rows = await db
    .select({ w: forwardingsTable, aktionen: workflows.aktionen })
    .from(forwardingsTable)
    .leftJoin(workflows, eq(workflows.id, forwardingsTable.workflowId))
    .where(eq(forwardingsTable.dokumentId, documentId))
    .orderBy(forwardingsTable.erstelltAm, forwardingsTable.id);
  return rows.map(({ w, aktionen: actions }) => {
    const a = (actions as WorkflowActionInput[] | null)?.[w.position];
    return {
      id: w.id,
      workflowName: w.workflowName,
      ziel: a?.art === "senden" ? new URL(a.url).host : null,
      stand: w.stand as Weitergabe["stand"],
      versuche: w.versuche,
      letzterVersuch: w.letzterVersuch?.toISOString() ?? null,
      naechsterVersuch: w.stand === "offen" ? w.naechsterVersuch.toISOString() : null,
      httpStatus: w.httpStatus,
      fehler: w.fehler,
      gesendetAm: w.gesendetAm?.toISOString() ?? null,
    };
  });
}
