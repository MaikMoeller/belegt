import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { BulkResult, Organization } from "../../shared/api/organization.ts";
import {
  CORRESPONDENT_REQUIRES_OWNER,
  changeWithinScope,
  type DocumentVisibility,
  ownerRequired,
} from "../access/document-visibility.ts";
import { ClassificationInput, classifyInTransaction, currentClassification } from "../classification/classification.ts";
import { isListed, setCorrespondent } from "../classification/set-correspondent.ts";
import { type Transaction, withActor } from "../db/actor.ts";
import type { Database } from "../db/client.ts";
import {
  correspondentsTable,
  documentCorrespondentsTable,
  documentDocumentTypesTable,
  documentsTable,
  documentTagsTable,
  documentTypesTable,
  fieldValuesTable,
  tags,
} from "../db/schema.ts";
import { conflictError, decodeFieldValue, encodeFieldValue, type Field, listFields } from "./catalog.ts";

/*
 * Tags, Dokumenttyp, Korrespondent und Feldwerte an Dokumenten, einzeln und als Sammelbearbeitung. Alles in einer Transaktion mit
 * Akteur; jede Zeile steht im Audit-Log. Die Sammelbearbeitung kann auch einordnen, mit denselben Regeln wie die
 * Einordnung eines einzelnen Dokuments (Trigger in Postgres: nicht nach der Löschung).
 */

const Id = z.uuid();

/** Einordnung in der Sammelbearbeitung: entstanden „eingang“ nimmt den Tag des Eingangs jedes Dokuments */
const BulkClassificationInput = ClassificationInput.extend({
  entstanden: z.union([ClassificationInput.shape.entstanden, z.literal("eingang")]),
  /** Nur Dokumente im Eingang; schon eingeordnete werden übersprungen. false ordnet alle neu ein (neue Version) */
  nurOffene: z.boolean().default(true),
});

export const OrganizationChangeInput = z
  .object({
    tagsHinzu: z.array(Id).max(50).default([]),
    tagsWeg: z.array(Id).max(50).default([]),
    /** undefined lässt den Typ, null entfernt ihn */
    dokumenttyp: Id.nullable().optional(),
    /** Korrespondent aus der Liste; undefined lässt ihn, null entfernt ihn */
    korrespondent: Id.nullable().optional(),
    /** wert null entfernt den Wert */
    felder: z
      .array(z.object({ feldId: Id, wert: z.unknown() }))
      .max(50)
      .default([]),
    einordnung: BulkClassificationInput.optional(),
  })
  .refine(
    (a) =>
      a.tagsHinzu.length + a.tagsWeg.length + a.felder.length > 0 ||
      a.dokumenttyp !== undefined ||
      a.korrespondent !== undefined ||
      a.einordnung !== undefined,
    { message: "Keine Änderung" },
  );
export type OrganizationChangeInput = z.infer<typeof OrganizationChangeInput>;

export const BulkOrganizationInput = z.intersection(
  z.object({ ids: z.array(Id).min(1).max(500) }),
  OrganizationChangeInput,
);

/** Tags, Dokumenttyp, Korrespondent und Feldwerte eines Dokuments */
export async function organizationForDocument(db: Database, documentId: string): Promise<Organization> {
  const [t, documentType, correspondents, values, fields] = await Promise.all([
    db
      .select({ id: tags.id, name: tags.name, farbe: tags.farbe })
      .from(documentTagsTable)
      .innerJoin(tags, eq(tags.id, documentTagsTable.tagId))
      .where(eq(documentTagsTable.dokumentId, documentId))
      .orderBy(sql`lower(${tags.name})`),
    db
      .select({ id: documentTypesTable.id, name: documentTypesTable.name, vorgabeArt: documentTypesTable.vorgabeArt })
      .from(documentDocumentTypesTable)
      .innerJoin(documentTypesTable, eq(documentTypesTable.id, documentDocumentTypesTable.dokumenttypId))
      .where(eq(documentDocumentTypesTable.dokumentId, documentId)),
    db
      .select({ id: correspondentsTable.id, name: correspondentsTable.name })
      .from(documentCorrespondentsTable)
      .innerJoin(correspondentsTable, eq(correspondentsTable.id, documentCorrespondentsTable.korrespondentId))
      .where(eq(documentCorrespondentsTable.dokumentId, documentId)),
    db.select().from(fieldValuesTable).where(eq(fieldValuesTable.dokumentId, documentId)),
    listFields(db),
  ]);
  const valuesByField = new Map(values.map((w) => [w.feldId, w]));
  return {
    tags: t,
    dokumenttyp: documentType[0] ?? null,
    korrespondent: correspondents[0] ?? null,
    felder: fields.flatMap((f) => {
      const w = valuesByField.get(f.id);
      const value = w ? decodeFieldValue(w) : null;
      return value === null ? [] : [{ feldId: f.id, name: f.name, typ: f.typ, wert: value }];
    }),
  };
}

/** Prüft eine Änderung vorab: Tags, Typ und Felder gibt es, jeder Wert passt zu seinem Feld */
async function prepareChange(tx: Transaction, a: OrganizationChangeInput) {
  const ids = [...new Set([...a.tagsHinzu, ...a.tagsWeg])];
  if (ids.length) {
    const existing = await tx.select({ id: tags.id }).from(tags).where(inArray(tags.id, ids));
    if (existing.length !== ids.length) throw conflictError("Unbekannter Tag");
  }
  if (a.dokumenttyp) {
    const [documentType] = await tx
      .select({ id: documentTypesTable.id })
      .from(documentTypesTable)
      .where(eq(documentTypesTable.id, a.dokumenttyp));
    if (!documentType) throw conflictError("Unbekannter Dokumenttyp");
  }
  if (a.korrespondent) {
    const [k] = await tx
      .select({ id: correspondentsTable.id })
      .from(correspondentsTable)
      .where(eq(correspondentsTable.id, a.korrespondent));
    if (!k) throw conflictError("Unbekannter Korrespondent");
  }
  const fieldsById = new Map<string, Field>((await listFields(tx)).map((f) => [f.id, f]));
  return a.felder.map(({ feldId, wert: value }) => {
    const field = fieldsById.get(feldId);
    if (!field) throw conflictError("Unbekanntes Feld");
    if (value === null || value === undefined || value === "") return { feldId, spalten: null };
    const validated = (() => {
      try {
        return encodeFieldValue(field, value);
      } catch {
        throw Object.assign(conflictError(`Ungültiger Wert für „${field.name}“`), { ungueltig: true });
      }
    })();
    return { feldId, spalten: validated };
  });
}

/** Fehler eines Dokuments als Text: Meldungen der Trigger (check_violation) und von retentionEnd, nie SQL */
function errorMessage(err: unknown): string {
  const e = err as { code?: string; message?: string; cause?: { code?: string; message?: string } };
  const errorSource = e?.code ? e : e?.cause;
  if (errorSource?.code === "23514") return errorSource.message ?? "Nicht erlaubt";
  if (err instanceof Error && !("code" in err) && !("cause" in err && err.cause)) return err.message;
  return "Nicht möglich";
}

async function documentReceivedDate(tx: Transaction, id: string): Promise<string | null> {
  const [d] = await tx.execute<{ tag: string }>(
    sql`select (eingegangen_am at time zone 'Europe/Berlin')::date::text as tag from dokumente where id = ${id}`,
  );
  return d?.tag ?? null;
}

/** Wendet eine geprüfte Änderung auf ein Dokument an */
async function applyChange(
  tx: Transaction,
  id: string,
  a: OrganizationChangeInput,
  values: Awaited<ReturnType<typeof prepareChange>>,
  scope?: DocumentVisibility,
): Promise<{ eingeordnet: boolean }> {
  const receivedDate = await documentReceivedDate(tx, id);
  if (!receivedDate) throw new Error("Nicht gefunden");
  if (a.tagsWeg.length)
    await tx
      .delete(documentTagsTable)
      .where(and(eq(documentTagsTable.dokumentId, id), inArray(documentTagsTable.tagId, a.tagsWeg)));
  for (const tagId of a.tagsHinzu)
    await tx.insert(documentTagsTable).values({ dokumentId: id, tagId }).onConflictDoNothing();
  if (a.dokumenttyp === null)
    await tx.delete(documentDocumentTypesTable).where(eq(documentDocumentTypesTable.dokumentId, id));
  else if (a.dokumenttyp)
    await tx
      .insert(documentDocumentTypesTable)
      .values({ dokumentId: id, dokumenttypId: a.dokumenttyp })
      .onConflictDoUpdate({
        target: documentDocumentTypesTable.dokumentId,
        set: { dokumenttypId: a.dokumenttyp, geaendertAm: sql`now()` },
        // Gleicher Typ: keine Änderung, kein Eintrag im Audit-Log
        setWhere: sql`${documentDocumentTypesTable.dokumenttypId} is distinct from excluded.dokumenttyp_id`,
      });
  if (a.korrespondent && !(await isListed(tx, a.korrespondent, scope, id)))
    throw ownerRequired(CORRESPONDENT_REQUIRES_OWNER);
  if (a.korrespondent !== undefined) await setCorrespondent(tx, id, a.korrespondent);
  for (const { feldId, spalten } of values) {
    const fieldCondition = and(eq(fieldValuesTable.dokumentId, id), eq(fieldValuesTable.feldId, feldId));
    if (!spalten) await tx.delete(fieldValuesTable).where(fieldCondition);
    else
      await tx
        .insert(fieldValuesTable)
        .values({ dokumentId: id, feldId, ...spalten })
        .onConflictDoUpdate({
          target: [fieldValuesTable.dokumentId, fieldValuesTable.feldId],
          set: { ...spalten, geaendertAm: sql`now()` },
          setWhere: sql`(${fieldValuesTable.wertText}, ${fieldValuesTable.wertZahl}, ${fieldValuesTable.wertDatum}, ${fieldValuesTable.wertBool})
            is distinct from (excluded.wert_text, excluded.wert_zahl, excluded.wert_datum, excluded.wert_bool)`,
        });
  }
  if (!a.einordnung) return { eingeordnet: false };
  const { nurOffene, ...classification } = a.einordnung;
  if (nurOffene && (await currentClassification(tx, id))) return { eingeordnet: false };
  await classifyInTransaction(
    tx,
    id,
    {
      ...classification,
      entstanden: classification.entstanden === "eingang" ? receivedDate : classification.entstanden,
    },
    scope,
  );
  return { eingeordnet: true };
}

/**
 * Ändert ein oder mehrere Dokumente in einer Transaktion. Jedes Dokument läuft in einem Savepoint, damit sein Fehler
 * im Ergebnis steht; scheitert eines, wird am Ende alles zurückgerollt (ok: false), sonst gilt alles (ok: true).
 * Eine ungültige Änderung (unbekannter Tag, falscher Wert) wirft vorab einen Konflikt.
 */
export async function applyBulkOrganizationChange(
  db: Database,
  ids: string[],
  a: OrganizationChangeInput,
  actor: string,
  /** Die Sicht eines Mitarbeiters: Jedes Dokument muss danach noch darin liegen (server/access/document-visibility.ts) */
  scope?: DocumentVisibility,
): Promise<{ ok: boolean; ergebnisse: BulkResult[] }> {
  const results: BulkResult[] = [];
  const rollback = Symbol("zurück");
  try {
    await withActor(db, actor, async (tx) => {
      const values = await prepareChange(tx, a);
      for (const id of [...new Set(ids)]) {
        try {
          const r = await tx.transaction((sp) =>
            changeWithinScope(sp as Transaction, id, scope, () => applyChange(sp as Transaction, id, a, values, scope)),
          );
          results.push({ id, ok: true, eingeordnet: r.eingeordnet });
        } catch (err) {
          results.push({ id, ok: false, fehler: errorMessage(err) });
        }
      }
      if (results.some((e) => !e.ok)) throw rollback;
    });
  } catch (err) {
    if (err !== rollback) throw err;
    return { ok: false, ergebnisse: results };
  }
  return { ok: true, ergebnisse: results };
}

/** Prüft eine Änderung, ohne sie anzuwenden (Aktionen eines Workflows beim Anlegen); wirft einen Konflikt */
export async function validateOrganizationChange(tx: Transaction, a: OrganizationChangeInput): Promise<void> {
  await prepareChange(tx, a);
}

/** Wendet eine Änderung in einer laufenden Transaktion mit Akteur auf ein Dokument an (Aktionen eines Workflows) */
export async function applyOrganizationChange(
  tx: Transaction,
  id: string,
  a: OrganizationChangeInput,
): Promise<{ eingeordnet: boolean }> {
  return applyChange(tx, id, a, await prepareChange(tx, a));
}

/** Ob ein Dokument existiert (für 404 vor einer Änderung) */
export async function documentExists(db: Database, id: string): Promise<boolean> {
  return (await db.select({ id: documentsTable.id }).from(documentsTable).where(eq(documentsTable.id, id))).length > 0;
}
