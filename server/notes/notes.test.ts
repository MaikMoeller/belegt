import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testApp } from "../test-app.ts";
import { testDatenbankUrl } from "../test-db.ts";
import { tokenAnlegen, zugangAnlegen } from "../test-zugaenge.ts";

describe.skipIf(!testDatenbankUrl)("Notizen gegen Postgres", { timeout: 30_000 }, () => {
  let t: Awaited<ReturnType<typeof testApp>>;
  let owner: string;
  let taxAdvisor: string;
  let auditor: string;
  const asUser =
    (cookie: string) =>
    (path: string, init: RequestInit = {}) =>
      t.anfrage(path, init, cookie);
  const post = (cookie: string, path: string, body?: unknown) =>
    t.anfrage(
      path,
      body === undefined
        ? { method: "POST" }
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      cookie,
    );
  const upload = async (name: string, createdOn = "2024-05-01") => {
    const f = new FormData();
    f.append("datei", new File([new TextEncoder().encode(`Inhalt ${name}`)], name));
    const d = (await (await asUser(owner)("/api/dokumente", { method: "POST", body: f })).json()) as { id: string };
    await post(owner, `/api/dokumente/${d.id}/einordnung`, { art: "frei", entstanden: createdOn });
    return d;
  };
  const notes = async (id: string, cookie = owner) =>
    (await (await asUser(cookie)(`/api/dokumente/${id}/notizen`)).json()) as {
      id: string;
      text: string;
      erstelltVon: string;
    }[];
  const search = async (q: string, cookie = owner) =>
    ((await (await asUser(cookie)(`/api/dokumente?suche=${encodeURIComponent(q)}`)).json()) as { id: string }[]).map(
      (d) => d.id,
    );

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

  it("Inhaber und Steuerberatung schreiben Notizen, der Prüfer sieht keine", async () => {
    const d = await upload("rechnung.txt");
    const res = await post(owner, `/api/dokumente/${d.id}/notizen`, { text: "  Beleg fehlt Leistungsdatum " });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      text: "Beleg fehlt Leistungsdatum",
      erstelltVon: "nutzer:anna@example.org",
    });
    expect(
      (await post(taxAdvisor, `/api/dokumente/${d.id}/notizen`, { text: "Nachgefragt beim Lieferanten" })).status,
    ).toBe(201);
    expect((await notes(d.id, taxAdvisor)).map((n) => n.text)).toEqual([
      "Beleg fehlt Leistungsdatum",
      "Nachgefragt beim Lieferanten",
    ]);
    expect((await post(auditor, `/api/dokumente/${d.id}/notizen`, { text: "Prüfer" })).status).toBe(403);
    expect((await asUser(auditor)(`/api/dokumente/${d.id}/notizen`)).status).toBe(403);
    expect((await post(owner, `/api/dokumente/${d.id}/notizen`, { text: "   " })).status).toBe(400);
    // Die Ausnahme für die Steuerberatung gilt nur für Notizen
    expect(
      (await post(taxAdvisor, `/api/dokumente/${d.id}/einordnung`, { art: "frei", entstanden: "2024-01-01" })).status,
    ).toBe(403);
  });

  it("Tokens lesen mit lesen und schreiben mit schreiben", async () => {
    const d = await upload("token.txt");
    const readToken = await tokenAnlegen(t, owner, "lesen");
    const writeToken = await tokenAnlegen(t, owner, "schreiben");
    const withToken = (token: string, init: RequestInit = {}) =>
      t.anfrage(`/api/dokumente/${d.id}/notizen`, {
        ...init,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      });
    expect((await withToken(readToken, { method: "POST", body: JSON.stringify({ text: "x" }) })).status).toBe(403);
    const created = await withToken(writeToken, { method: "POST", body: JSON.stringify({ text: "Vom Programm" }) });
    expect(created.status).toBe(201);
    expect((await created.json()).erstelltVon).toBe("token:schreiben");
    expect((await (await withToken(readToken)).json()).map((n: { text: string }) => n.text)).toEqual(["Vom Programm"]);
  });

  it("lässt sich nur ergänzen: Ändern und Löschen lehnt Postgres ab, Zurückziehen blendet aus", async () => {
    const d = await upload("anhang.txt");
    const n = await (await post(taxAdvisor, `/api/dokumente/${d.id}/notizen`, { text: "Tippfehler drin" })).json();
    await expect(t.sql`update notizen set text = 'anders' where id = ${n.id}`).rejects.toThrow("nur ergänzt");
    await expect(t.sql`delete from notizen where id = ${n.id}`).rejects.toThrow("nur ergänzt");
    // Zurückziehen darf, wer sie schrieb, und der Inhaber; nicht jemand anderes
    const foreign = await (await post(owner, `/api/dokumente/${d.id}/notizen`, { text: "Vom Inhaber" })).json();
    expect((await post(taxAdvisor, `/api/dokumente/${d.id}/notizen/${foreign.id}/zurueckziehen`)).status).toBe(404);
    expect((await post(taxAdvisor, `/api/dokumente/${d.id}/notizen/${n.id}/zurueckziehen`)).status).toBe(200);
    expect((await post(taxAdvisor, `/api/dokumente/${d.id}/notizen/${n.id}/zurueckziehen`)).status).toBe(404);
    expect((await notes(d.id)).map((x) => x.text)).toEqual(["Vom Inhaber"]);
    expect((await post(owner, `/api/dokumente/${d.id}/notizen/${foreign.id}/zurueckziehen`)).status).toBe(200);
    expect(await notes(d.id)).toEqual([]);
    // Beides bleibt im Nachweis: im Audit-Log ohne Text, mit Hash; der Widerruf unveränderbar
    const log = await t.sql`select new_value from audit_log where table_name = 'notizen' and row_id = ${n.id}`;
    expect(log[0]!.new_value).not.toHaveProperty("text");
    expect(log[0]!.new_value.text_sha256).toMatch(/^[0-9a-f]{64}$/);
    await expect(t.sql`delete from notiz_widerrufe where notiz_id = ${n.id}`).rejects.toThrow("nur ergänzt");
    const ownerHistory = (await (await asUser(owner)(`/api/dokumente/${d.id}/verlauf`)).json()).ereignisse as {
      tabelle: string;
    }[];
    expect(ownerHistory.filter((e) => e.tabelle.startsWith("notiz")).map((e) => e.tabelle)).toEqual([
      "notizen",
      "notizen",
      "notiz_widerrufe",
      "notiz_widerrufe",
    ]);
    const auditorHistory = (await (await asUser(auditor)(`/api/dokumente/${d.id}/verlauf`)).json()).ereignisse as {
      tabelle: string;
    }[];
    expect(auditorHistory.filter((e) => e.tabelle.startsWith("notiz"))).toEqual([]);
  });

  it("die Suche findet Notizen, aber nicht zurückgezogene und nicht für den Prüfer", async () => {
    const d = await upload("suche.txt");
    await post(owner, `/api/dokumente/${d.id}/notizen`, { text: "Rückfrage zur Zollanmeldung" });
    expect(await search("Zollanmeldung")).toEqual([d.id]);
    expect(await search("Zollanmeldung", taxAdvisor)).toEqual([d.id]);
    expect(await search("Zollanmeldung", auditor)).toEqual([]);
    const removed = await (await post(owner, `/api/dokumente/${d.id}/notizen`, { text: "Kühlschrankquittung" })).json();
    expect(await search("Kühlschrankquittung")).toEqual([d.id]);
    await post(owner, `/api/dokumente/${d.id}/notizen/${removed.id}/zurueckziehen`);
    expect(await search("Kühlschrankquittung")).toEqual([]);
  });

  it("geht mit der Löschung des Dokuments, auch aus der Suche; danach kommt keine neue dazu", async () => {
    const d = await upload("weg.txt");
    const n = await (
      await post(owner, `/api/dokumente/${d.id}/notizen`, { text: "Vertraulicher Hinweis Gartenhaus" })
    ).json();
    await post(owner, `/api/dokumente/${d.id}/notizen/${n.id}/zurueckziehen`);
    await post(owner, `/api/dokumente/${d.id}/notizen`, { text: "Zweiter Hinweis Gartenhaus" });
    expect(await search("Gartenhaus")).toEqual([d.id]);
    expect((await post(owner, `/api/dokumente/${d.id}/loeschung`)).status).toBe(201);
    expect(await t.sql`select 1 from notizen where dokument_id = ${d.id}`).toHaveLength(0);
    expect(await t.sql`select 1 from notiz_widerrufe where notiz_id = ${n.id}`).toHaveLength(0);
    expect(await search("Gartenhaus")).toEqual([]);
    const created = await post(owner, `/api/dokumente/${d.id}/notizen`, { text: "Nach der Löschung" });
    expect(created.status).toBe(409);
    // Im Audit-Log steht das Entfernen, ohne Text
    const removedRow = await t.sql`select old_value from audit_log where table_name = 'notizen' and action = 'DELETE'
                                   and old_value ->> 'dokument_id' = ${d.id}`;
    expect(removedRow).toHaveLength(2);
    expect(removedRow.every((e) => !("text" in e.old_value))).toBe(true);
    const findings = await (await asUser(owner)("/api/pruefung")).json();
    expect(findings.ok).toBe(true);
  });

  it("lässt keine Notiz nachkommen, die während der Löschung geschrieben wird", async () => {
    const d = await upload("nebenlaeufig.txt");
    let finish = () => {};
    let written = () => {};
    const isWritten = new Promise<void>((r) => {
      written = r;
    });
    const writer = t.sql
      .begin(async (tx) => {
        await tx`insert into notizen (dokument_id, text, erstellt_von) values (${d.id}, 'gleichzeitig', 'x')`;
        written();
        await new Promise<void>((r) => {
          finish = r;
        });
      })
      .catch((e: unknown) => e);
    await isWritten;
    const deletion = post(owner, `/api/dokumente/${d.id}/loeschung`);
    await new Promise((r) => setTimeout(r, 300));
    finish();
    await writer;
    expect((await deletion).status).toBe(201);
    expect(await t.sql`select 1 from notizen where dokument_id = ${d.id}`).toHaveLength(0);
  });
});
