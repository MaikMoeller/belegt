import { inArray } from "drizzle-orm";
import { z } from "zod";
import type { ResolvedSuggestion } from "../../shared/api/organization.ts";
import type { Database } from "../db/client.ts";
import { correspondentsTable, documentTypesTable, tags } from "../db/schema.ts";
import { conflictError, decodeFieldValue, encodeFieldValue, listFields } from "./catalog.ts";

/*
 * Vorschläge für Tags, Dokumenttyp, Korrespondent und Feldwerte, wie sie eine Regel speichert. Ein Vorschlag ist nur ein Vorschlag:
 * Gesetzt wird er erst, wenn ein Mensch ihn übernimmt. Was seit dem Anlegen der Regel gelöscht wurde, fällt weg.
 */

const Id = z.uuid();

export const OrganizationSuggestionInput = z.object({
  tags: z.array(Id).max(20).default([]),
  dokumenttyp: Id.nullable().default(null),
  korrespondent: Id.nullable().default(null),
  felder: z
    .array(z.object({ feldId: Id, wert: z.unknown() }))
    .max(20)
    .default([]),
});
export type OrganizationSuggestionInput = z.infer<typeof OrganizationSuggestionInput>;

/** Prüft einen Vorschlag beim Anlegen einer Regel und gibt ihn mit gespeicherten Werten zurück (Betrag in Cent) */
export async function validateOrganizationSuggestion(
  db: Database,
  o: OrganizationSuggestionInput,
): Promise<OrganizationSuggestionInput> {
  if (o.tags.length) {
    const existing = await db.select({ id: tags.id }).from(tags).where(inArray(tags.id, o.tags));
    if (existing.length !== new Set(o.tags).size) throw conflictError("Unbekannter Tag");
  }
  if (o.dokumenttyp) {
    const existing = await db
      .select({ id: documentTypesTable.id })
      .from(documentTypesTable)
      .where(inArray(documentTypesTable.id, [o.dokumenttyp]));
    if (!existing.length) throw conflictError("Unbekannter Dokumenttyp");
  }
  if (o.korrespondent) {
    const existing = await db
      .select({ id: correspondentsTable.id })
      .from(correspondentsTable)
      .where(inArray(correspondentsTable.id, [o.korrespondent]));
    if (!existing.length) throw conflictError("Unbekannter Korrespondent");
  }
  const fieldsById = new Map((await listFields(db)).map((f) => [f.id, f]));
  return {
    tags: [...new Set(o.tags)],
    dokumenttyp: o.dokumenttyp,
    korrespondent: o.korrespondent,
    felder: o.felder.map(({ feldId, wert: value }) => {
      const field = fieldsById.get(feldId);
      if (!field) throw conflictError("Unbekanntes Feld");
      try {
        return { feldId, wert: decodeFieldValue(encodeFieldValue(field, value)) };
      } catch {
        throw Object.assign(conflictError(`Ungültiger Wert für „${field.name}“`), { ungueltig: true });
      }
    }),
  };
}

/** Der Vorschlag mit Namen; Gelöschtes und Werte, die nicht mehr passen (etwa eine entfernte Option), fallen weg */
export async function resolveOrganizationSuggestion(db: Database, raw: unknown): Promise<ResolvedSuggestion | null> {
  const o = OrganizationSuggestionInput.safeParse(raw ?? {});
  if (!o.success) return null;
  const { tags: tagIds, dokumenttyp, korrespondent, felder } = o.data;
  const [t, documentType, correspondent, fields] = await Promise.all([
    tagIds.length
      ? db.select({ id: tags.id, name: tags.name, farbe: tags.farbe }).from(tags).where(inArray(tags.id, tagIds))
      : [],
    dokumenttyp
      ? db
          .select({ id: documentTypesTable.id, name: documentTypesTable.name })
          .from(documentTypesTable)
          .where(inArray(documentTypesTable.id, [dokumenttyp]))
      : [],
    korrespondent
      ? db
          .select({ id: correspondentsTable.id, name: correspondentsTable.name })
          .from(correspondentsTable)
          .where(inArray(correspondentsTable.id, [korrespondent]))
      : [],
    felder.length ? listFields(db) : [],
  ]);
  const fieldsById = new Map(fields.map((f) => [f.id, f]));
  const resolved: ResolvedSuggestion = {
    tags: t,
    dokumenttyp: documentType[0] ?? null,
    korrespondent: correspondent[0] ?? null,
    felder: felder.flatMap(({ feldId, wert: value }) => {
      const field = fieldsById.get(feldId);
      if (!field) return [];
      try {
        const w = decodeFieldValue(encodeFieldValue(field, value));
        return w === null ? [] : [{ feldId, name: field.name, typ: field.typ, wert: w }];
      } catch {
        return [];
      }
    }),
  };
  return resolved.tags.length || resolved.dokumenttyp || resolved.korrespondent || resolved.felder.length
    ? resolved
    : null;
}
