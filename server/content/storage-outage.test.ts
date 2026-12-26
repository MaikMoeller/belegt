import type { PdfReader } from "@speicherstadt/pdf";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ingestDocument } from "../documents/documents.ts";
import { retryStorageErrors } from "../storage/original.ts";
import { createS3Storage, type Fetch } from "../storage/s3.ts";
import { testApp } from "../test-app.ts";
import { testDatenbankUrl } from "../test-db.ts";
import { photoPdf } from "../test-pdf.ts";
import { extractPendingContent } from "./content.ts";

/** Ein Ausfall des Speichers liegt nicht am Dokument: Der Text kommt, sobald der Speicher wieder antwortet */
describe.skipIf(!testDatenbankUrl)("Text bei ausgefallenem Speicher", { timeout: 30_000 }, () => {
  let t: Awaited<ReturnType<typeof testApp>>;
  let ids: string[];
  let number = 0;
  beforeAll(async () => {
    t = await testApp();
  });
  afterAll(() => t?.aufraeumen());
  beforeEach(async () => {
    await extractPendingContent(t, { ocr: false });
    ids = [];
    for (let i = 0; i < 3; i++) {
      const bytes = new TextEncoder().encode(`Quittung ${++number}`);
      const d = await ingestDocument(t, {
        bytes,
        fileName: `q${number}.txt`,
        source: "upload",
        actor: "system:test",
      });
      ids.push(d.id);
    }
  });
  const s3 = (request: Fetch) => ({
    db: t.db,
    speicher: createS3Storage(
      {
        endpoint: "http://s3.test",
        bucket: "archiv",
        region: "x",
        accessKeyId: "a",
        secretAccessKey: "b",
        pathStyle: true,
        retentionDays: 0,
      },
      request,
    ),
  });
  const errors = async () =>
    (await t.sql`select fehler from inhalte where dokument_id = any(${ids}) and fehler is not null`).map(
      (r) => r.fehler,
    );

  it.each<[string, Fetch]>([
    ["antwortet mit 503", async () => new Response("<Error><Code>SlowDown</Code></Error>", { status: 503 })],
    ["ist nicht erreichbar", () => Promise.reject(Object.assign(new Error("weg"), { code: "ConnectionRefused" }))],
  ])("S3 %s: kein Eintrag, danach werden alle gelesen", async (_name, request) => {
    expect(await extractPendingContent(s3(request), { ocr: false })).toEqual({
      processed: 0,
      failed: 0,
      meldung: "Speicher nicht erreichbar",
    });
    expect(await errors()).toEqual([]);
    expect(await extractPendingContent(t, { ocr: false })).toEqual({ processed: 3, failed: 0 });
  });

  it("gibt frei, was früher als Fehler von S3 am Dokument stand, und nichts anderes", async () => {
    await t.sql`insert into inhalte (dokument_id, fehler) values
      (${ids[0]!}, 'S3 Lesen: 503 SlowDown'), (${ids[1]!}, 'S3 Lesen: 500'), (${ids[2]!}, 'Nicht lesbar')`;
    await t.sql`insert into archivfassungen (dokument_id, fehler) values
      (${ids[0]!}, 'ENOSPC: no space left on device, write'), (${ids[1]!}, 'Archivfassung zu groß')`;
    expect(await retryStorageErrors(t.db)).toBe(3);
    expect(await t.sql`select fehler from archivfassungen`).toEqual([{ fehler: "Archivfassung zu groß" }]);
    expect(await extractPendingContent(t, { ocr: false })).toEqual({ processed: 2, failed: 0 });
    expect(await errors()).toEqual(["Nicht lesbar"]);
    expect(await retryStorageErrors(t.db)).toBe(0);
  });

  it("meldet einen vollen Datenträger, ohne ihn am Dokument festzuhalten", async () => {
    await extractPendingContent(t, { ocr: false });
    const bytes = await photoPdf({ text: "Voll" });
    const d = await ingestDocument(t, { bytes, fileName: "voll.pdf", source: "upload", actor: "system:test" });
    const full = () => Promise.reject(Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }));
    const reader = new Proxy({} as PdfReader, { get: () => full });
    expect(await extractPendingContent(t, { ocr: false, reader })).toEqual({
      processed: 0,
      failed: 0,
      meldung: "ENOSPC: no space left on device",
    });
    expect(await t.sql`select 1 from inhalte where dokument_id = ${d.id}`).toHaveLength(0);
  });
});
