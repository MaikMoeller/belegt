import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testApp } from "../test-app.ts";
import { testDatenbankUrl } from "../test-db.ts";

const json = (body: unknown, method = "POST"): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

describe.skipIf(!testDatenbankUrl)("Eigene Fristvorlagen gegen Postgres", () => {
  let t: Awaited<ReturnType<typeof testApp>>;
  let owner: string;
  let taxAdvisor: string;
  const asUser =
    (cookie: string) =>
    (path: string, init: RequestInit = {}) =>
      t.anfrage(path, init, cookie);

  beforeAll(async () => {
    t = await testApp();
    owner = (await t.registrieren("anna@example.org")).cookie;
    const { pfad: path } = await (await asUser(owner)("/api/einladungen", json({ rolle: "steuerberatung" }))).json();
    taxAdvisor = (
      await t.registrieren("kanzlei@example.org", "ein-langes-passwort", {
        "x-belegt-einladung": path.split("/").pop(),
      })
    ).cookie;
  });
  afterAll(() => t?.aufraeumen());

  it("legt Vorlagen an, listet sie nach Name und lehnt doppelte Namen und Unsinn ab", async () => {
    const warranty = await asUser(owner)("/api/fristvorlagen", json({ name: "Garantie", monate: 24 }));
    expect(warranty.status).toBe(201);
    expect(await warranty.json()).toMatchObject({ name: "Garantie", monate: 24 });
    expect((await asUser(owner)("/api/fristvorlagen", json({ name: "Arbeitsvertrag", monate: 120 }))).status).toBe(201);
    expect((await asUser(owner)("/api/fristvorlagen", json({ name: "garantie", monate: 12 }))).status).toBe(409);
    expect((await asUser(owner)("/api/fristvorlagen", json({ name: "Null", monate: 0 }))).status).toBe(400);
    expect((await asUser(owner)("/api/fristvorlagen", json({ name: "", monate: 6 }))).status).toBe(400);

    const list = (await (await asUser(owner)("/api/fristvorlagen")).json()) as { name: string }[];
    expect(list.map((v) => v.name)).toEqual(["Arbeitsvertrag", "Garantie"]);
  });

  it("die Steuerberatung liest, ändert aber nichts; der Inhaber löscht", async () => {
    expect((await asUser(taxAdvisor)("/api/fristvorlagen")).status).toBe(200);
    expect((await asUser(taxAdvisor)("/api/fristvorlagen", json({ name: "Kanzlei", monate: 6 }))).status).toBe(403);
    const [v] = (await (await asUser(owner)("/api/fristvorlagen")).json()) as { id: string }[];
    expect((await asUser(owner)(`/api/fristvorlagen/${v!.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await asUser(owner)(`/api/fristvorlagen/${v!.id}`, { method: "DELETE" })).status).toBe(404);
  });
});
