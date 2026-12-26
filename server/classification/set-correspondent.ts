import { eq, sql } from "drizzle-orm";
import { type DocumentVisibility, visibleDocumentCondition } from "../access/document-visibility.ts";
import type { Transaction } from "../db/actor.ts";
import type { Database } from "../db/client.ts";
import { correspondentsTable, documentCorrespondentsTable } from "../db/schema.ts";

/*
 * Korrespondent eines Dokuments setzen, ohne weitere Abhängigkeiten: Die Einordnung (server/classification/) nutzt das
 * auch, und ordnung.ts hängt selbst an der Einordnung.
 */

export type Correspondent = typeof correspondentsTable.$inferSelect;

/**
 * Der Korrespondent mit diesem Namen (ohne Groß- und Kleinschreibung), angelegt, falls es ihn nicht gibt; gekürzt auf
 * 300 Zeichen. Neu angelegte lernt Belegt („automatisch“) wie alle anderen.
 */
export async function correspondentByName(tx: Transaction, name: string): Promise<Correspondent> {
  const n = name.trim().slice(0, 300);
  if (!n) throw new Error("Name fehlt");
  await tx.execute(sql`insert into korrespondenten (name) values (${n}) on conflict ((lower(name))) do nothing`);
  const [k] = await tx.select().from(correspondentsTable).where(sql`lower(${correspondentsTable.name}) = lower(${n})`);
  return k!;
}

/**
 * Der Korrespondent mit diesem Namen (ohne Groß- und Kleinschreibung), ohne ihn anzulegen; null, wenn er nicht in der
 * Liste steht, die der Mitarbeiter sieht (korrespondentenListen in server/organization/correspondents.ts). Den das Dokument
 * documentId schon hat, sieht er dort und darf ihn stehen lassen, auch wenn er nicht in der Liste steht
 */
export async function listedCorrespondent(
  db: Database | Transaction,
  name: string,
  sicht?: DocumentVisibility,
  documentId?: string,
): Promise<Correspondent | null> {
  const [k] = await db
    .select()
    .from(correspondentsTable)
    .where(sql`lower(${correspondentsTable.name}) = lower(${name.trim().slice(0, 300)})`);
  return k && (await isListed(db, k.id, sicht, documentId)) ? k : null;
}

/** Ob ein Korrespondent in der Liste des Mitarbeiters steht oder schon am Dokument documentId (listedCorrespondent) */
export async function isListed(
  db: Database | Transaction,
  id: string,
  sicht?: DocumentVisibility,
  documentId?: string,
): Promise<boolean> {
  if (!sicht?.scope) return true;
  if (documentId) {
    const [current] = await db
      .select({ id: documentCorrespondentsTable.korrespondentId })
      .from(documentCorrespondentsTable)
      .where(eq(documentCorrespondentsTable.dokumentId, documentId));
    if (current?.id === id) return true;
  }
  const { nurEigeneMails, korrespondenten: allowed } = sicht.scope;
  if (!nurEigeneMails) return !allowed.length || allowed.includes(id);
  const [used] = await db.execute(sql`
    select 1 from dokument_korrespondenten dk where dk.korrespondent_id = ${id}
       and not exists (select 1 from loeschungen l where l.dokument_id = dk.dokument_id and l.bestaetigt_am is not null)
       and ${visibleDocumentCondition("dk.dokument_id", sicht)} limit 1`);
  return !!used;
}

/** Setzt den Korrespondenten eines Dokuments (null entfernt ihn); derselbe noch einmal ändert nichts */
export async function setCorrespondent(tx: Transaction, documentId: string, correspondentId: string | null) {
  if (correspondentId === null) {
    await tx.delete(documentCorrespondentsTable).where(eq(documentCorrespondentsTable.dokumentId, documentId));
    return;
  }
  await tx
    .insert(documentCorrespondentsTable)
    .values({ dokumentId: documentId, korrespondentId: correspondentId })
    .onConflictDoUpdate({
      target: documentCorrespondentsTable.dokumentId,
      set: { korrespondentId: correspondentId, geaendertAm: sql`now()` },
      // Gleicher Korrespondent: keine Änderung, kein Eintrag im Audit-Log
      setWhere: sql`${documentCorrespondentsTable.korrespondentId} is distinct from excluded.korrespondent_id`,
    });
}
