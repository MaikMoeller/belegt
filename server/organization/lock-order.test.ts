import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { classify } from "../classification/classification.ts";
import { correspondentByName } from "../classification/set-correspondent.ts";
import { lockAuditLog, type Transaction, withActor } from "../db/actor.ts";
import type { Database } from "../db/client.ts";
import { ingestDocumentOnce } from "../documents/duplicates.ts";
import { testApp } from "../test-app.ts";
import { testDatenbankUrl } from "../test-db.ts";
import {
  createDocumentType,
  createField,
  createTag,
  documentTypeByName,
  tagByName,
  updateDocumentType,
  updateField,
  updateTag,
} from "./catalog.ts";
import { createCorrespondent, updateCorrespondent } from "./correspondents.ts";

/*
 * Ein Import (Paperless-ngx, Sammelbearbeitung) hält die Hash-Kette und legt Namen an. Legt jemand gleichzeitig denselben
 * Namen an, nimmt auch er zuerst die Kette: Hielte er schon den Eintrag im eindeutigen Index, warteten beide im Kreis.
 */
describe.skipIf(!testDatenbankUrl)("Gleicher neuer Name neben einem laufenden Import", () => {
  let t: Awaited<ReturnType<typeof testApp>>;
  let sql: postgres.Sql;
  let db: Database;

  beforeAll(async () => {
    t = await testApp();
    sql = postgres(testDatenbankUrl!, { max: 6, onnotice: () => {} });
    db = drizzle(sql);
  });
  afterAll(async () => {
    await sql?.end();
    await t?.aufraeumen();
  });

  const byName = {
    korrespondent: correspondentByName,
    tag: tagByName,
    dokumenttyp: documentTypeByName,
    feld: (tx: Transaction, name: string) => tx.execute(`insert into felder (name, typ) values ('${name}', 'text')`),
  };
  const document = async () => {
    const bytes = new TextEncoder().encode("Neuer Name");
    const r = await ingestDocumentOnce(t, { bytes, fileName: "n.txt", source: "upload", actor: "a" });
    return r.document!.id;
  };
  const tag = (name: string) => ({ name, farbe: "blau" }) as Parameters<typeof createTag>[1];
  const party = (name: string) => ({ name, vorgabeArt: null });
  const cases: [string, keyof typeof byName, (name: string) => Promise<() => Promise<unknown>>][] = [
    ["Korrespondent anlegen", "korrespondent", async (name) => () => createCorrespondent(db, party(name), "a")],
    [
      "Korrespondent umbenennen",
      "korrespondent",
      async (name) => {
        const { id } = await createCorrespondent(db, party("Alt"), "a");
        return () => updateCorrespondent(db, id, { name }, "a");
      },
    ],
    [
      "mit neuem Korrespondenten einordnen",
      "korrespondent",
      async (name) => {
        const id = await document();
        return () => classify(db, id, { art: "beleg", entstanden: "2026-05-05", korrespondent: name }, "a");
      },
    ],
    ["Tag anlegen", "tag", async (name) => () => createTag(db, tag(name), "a")],
    [
      "Tag umbenennen",
      "tag",
      async (name) => {
        const { id } = await createTag(db, tag("Alt"), "a");
        return () => updateTag(db, id, { name }, "a");
      },
    ],
    ["Dokumenttyp anlegen", "dokumenttyp", async (name) => () => createDocumentType(db, party(name), "a")],
    [
      "Dokumenttyp umbenennen",
      "dokumenttyp",
      async (name) => {
        const { id } = await createDocumentType(db, party("Alt"), "a");
        return () => updateDocumentType(db, id, { name }, "a");
      },
    ],
    ["Feld anlegen", "feld", async (name) => () => createField(db, { name, typ: "text", optionen: [] }, "a")],
    [
      "Feld umbenennen",
      "feld",
      async (name) => {
        const { id } = await createField(db, { name: "Alt", typ: "text", optionen: [] }, "a");
        return () => updateField(db, id, { name }, "a");
      },
    ],
  ];

  it.each(cases)("%s: kein Deadlock", async (title, kind, prepare) => {
    const work = await prepare(title);
    const running: Promise<unknown>[] = [];
    await withActor(db, "import", async (tx) => {
      await lockAuditLog(tx);
      running.push(work().catch((err) => err.message));
      const waiting = () =>
        sql`select 1 from pg_locks where locktype = 'advisory' and not granted
              and database = (select oid from pg_database where datname = current_database())`;
      await expect.poll(async () => (await waiting()).length).toBe(1);
      await byName[kind](tx, title);
    });
    // Der Import gelingt; der andere bekommt den vorhandenen Eintrag oder den üblichen Konflikt
    const [result] = await Promise.all(running);
    expect(title.includes("einordnen") ? (result as { korrespondent: string }).korrespondent : result).toBe(
      title.includes("einordnen") ? title : "Den Namen gibt es schon",
    );
  });
});
