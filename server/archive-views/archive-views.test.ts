import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testApp } from "../test-app.ts";
import { testDatenbankUrl } from "../test-db.ts";
import { tokenAnlegen, zugangAnlegen } from "../test-zugaenge.ts";

describe.skipIf(!testDatenbankUrl)("Gespeicherte Ansichten gegen Postgres", { timeout: 30_000 }, () => {
  let t: Awaited<ReturnType<typeof testApp>>;
  let owner: string;
  let taxAdvisor: string;
  let auditor: string;
  const send = (cookie: string, method: string, path: string, body?: unknown) =>
    t.anfrage(
      path,
      body === undefined
        ? { method: method }
        : { method: method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      cookie,
    );
  const list = async (cookie: string) =>
    (await (await send(cookie, "GET", "/api/ansichten")).json()) as {
      id: string;
      name: string;
      parameter: Record<string, string>;
      fuerAlle: boolean;
      eigene: boolean;
    }[];

  beforeAll(async () => {
    t = await testApp();
    owner = (await t.registrieren("anna@example.org")).cookie;
    taxAdvisor = await zugangAnlegen(t, owner, "stb@example.org", { rolle: "steuerberatung" });
    auditor = await zugangAnlegen(t, owner, "pruefer@example.org", {
      rolle: "pruefer",
      zeitraum: { von: "2024-01-01", bis: "2024-12-31" },
    });
  });
  afterAll(() => t?.aufraeumen());

  it("speichert Parameter in fester Form, je Zugang; „für alle“ sieht die Steuerberatung, der Prüfer nicht", async () => {
    const own = await send(owner, "POST", "/api/ansichten", {
      name: "Strom",
      parameter: { suche: " Strom ", gruppe: "pflicht", seite: "3", unbekannt: "x" },
    });
    expect(own.status).toBe(201);
    expect(await own.json()).toMatchObject({
      name: "Strom",
      parameter: { suche: "Strom", gruppe: "pflicht" },
      fuerAlle: false,
      eigene: true,
    });
    const shared = await send(owner, "POST", "/api/ansichten", {
      name: "Offene Belege",
      parameter: { gruppe: "offen" },
      fuerAlle: true,
    });
    expect(shared.status).toBe(201);
    expect((await send(taxAdvisor, "POST", "/api/ansichten", { name: "Meine", parameter: {} })).status).toBe(201);
    expect((await send(auditor, "POST", "/api/ansichten", { name: "Prüfung", parameter: {} })).status).toBe(201);

    expect((await list(owner)).map((a) => a.name)).toEqual(["Strom", "Offene Belege"]);
    expect((await list(taxAdvisor)).map((a) => [a.name, a.eigene])).toEqual([
      ["Offene Belege", false],
      ["Meine", true],
    ]);
    expect((await list(auditor)).map((a) => a.name)).toEqual(["Prüfung"]);
  });

  it("nur der Inhaber gibt für alle frei; fremde Ansichten ändert und löscht niemand", async () => {
    expect(
      (await send(taxAdvisor, "POST", "/api/ansichten", { name: "X", parameter: {}, fuerAlle: true })).status,
    ).toBe(403);
    const shared = (await list(taxAdvisor)).find((a) => a.name === "Offene Belege")!;
    expect((await send(taxAdvisor, "PATCH", `/api/ansichten/${shared.id}`, { name: "Meins" })).status).toBe(404);
    expect((await send(taxAdvisor, "DELETE", `/api/ansichten/${shared.id}`)).status).toBe(404);
    expect((await send(auditor, "DELETE", `/api/ansichten/${shared.id}`)).status).toBe(404);
    const mine = (await list(taxAdvisor)).find((a) => a.name === "Meine")!;
    expect((await send(taxAdvisor, "PATCH", `/api/ansichten/${mine.id}`, { fuerAlle: true })).status).toBe(403);
    expect((await send(owner, "PATCH", `/api/ansichten/${mine.id}`, { name: "Gestohlen" })).status).toBe(404);
  });

  it("Name je Zugang eindeutig ohne Groß- und Kleinschreibung, bei anderen Zugängen frei", async () => {
    expect((await send(owner, "POST", "/api/ansichten", { name: "STROM", parameter: {} })).status).toBe(409);
    expect((await send(taxAdvisor, "POST", "/api/ansichten", { name: "Strom", parameter: {} })).status).toBe(201);
    expect((await send(owner, "POST", "/api/ansichten", { name: "  ", parameter: {} })).status).toBe(400);
  });

  it("umbenennen, Reihenfolge und löschen, alles im Audit-Log", async () => {
    const before = await list(owner);
    const electricity = before.find((a) => a.name === "Strom")!;
    const openView = before.find((a) => a.name === "Offene Belege")!;
    const renamed = await send(owner, "PATCH", `/api/ansichten/${electricity.id}`, {
      name: "Strom und Gas",
      parameter: { suche: "Gas", sortierung: "alt" },
    });
    expect(await renamed.json()).toMatchObject({
      name: "Strom und Gas",
      parameter: { suche: "Gas", sortierung: "alt" },
    });
    expect(
      (await send(owner, "POST", "/api/ansichten/reihenfolge", { ids: [openView.id, electricity.id] })).status,
    ).toBe(200);
    expect((await list(owner)).map((a) => a.name)).toEqual(["Offene Belege", "Strom und Gas"]);
    // Eine fremde ID in der Reihenfolge ändert nichts
    const foreign = (await list(taxAdvisor)).find((a) => a.eigene)!;
    expect(
      (await send(owner, "POST", "/api/ansichten/reihenfolge", { ids: [electricity.id, foreign.id] })).status,
    ).toBe(404);
    expect((await list(owner)).map((a) => a.name)).toEqual(["Offene Belege", "Strom und Gas"]);

    expect((await send(owner, "DELETE", `/api/ansichten/${electricity.id}`)).status).toBe(200);
    expect((await list(owner)).map((a) => a.name)).toEqual(["Offene Belege"]);
    const log = await t.sql<{ action: string; actor: string; old_value: { name: string } | null }[]>`
      select action, actor, old_value from audit_log
       where table_name = 'gespeicherte_ansichten' and row_id = ${electricity.id} order by seq`;
    expect(log.map((e) => e.action)).toEqual(["INSERT", "UPDATE", "UPDATE", "DELETE"]);
    expect(log.every((e) => e.actor === "nutzer:anna@example.org")).toBe(true);
    expect(log.at(-1)!.old_value!.name).toBe("Strom und Gas");
    const [chain] = await t.sql<{ n: number }[]>`select count(*)::int as n from belegt_integrity_problems(10)`;
    expect(chain!.n).toBe(0);
  });

  it("Programme mit Token haben keine Ansichten", async () => {
    const token = await tokenAnlegen(t, owner, "schreiben");
    const res = await t.app.request("http://localhost:3000/api/ansichten", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
  });

  it("die Liste sortiert nach Wunsch", async () => {
    for (const name of ["b.txt", "a.txt", "c.txt"]) {
      const f = new FormData();
      f.append("datei", new File([new TextEncoder().encode(name)], name));
      await t.anfrage("/api/dokumente", { method: "POST", body: f }, owner);
    }
    const names = async (sortOrder: string) =>
      (
        (await (await send(owner, "GET", `/api/dokumente?sortierung=${sortOrder}`)).json()) as {
          dateiname: string;
        }[]
      ).map((d) => d.dateiname);
    expect(await names("neu")).toEqual(["c.txt", "a.txt", "b.txt"]);
    expect(await names("alt")).toEqual(["b.txt", "a.txt", "c.txt"]);
    expect(await names("titel")).toEqual(["a.txt", "b.txt", "c.txt"]);
    expect((await send(owner, "GET", "/api/dokumente?sortierung=zufall")).status).toBe(400);
  });
});
