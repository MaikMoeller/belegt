import { angabenZumBetrieb, LEERE_ANGABEN } from "@speicherstadt/gobd-kern/verfahrensdoku";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { CompanySettings } from "../../shared/api/operations.ts";
import { mitAkteur } from "../db/akteur.ts";
import type { Datenbank } from "../db/client.ts";
import { einstellungen } from "../db/schema.ts";

/**
 * Angaben zum Betrieb: alle Felder aus dem Schema des GoBD-Kerns (Beschriftung, Höchstlänge, Lücke je Feld), dazu
 * „aufsicht“, das die Frist für Buchungsbelege verlängert (Art. 97 § 19a Abs. 3 EGAO). Name und Anschrift stehen auch
 * in der index.xml des Z3-Exports.
 */
export const SettingsInput = angabenZumBetrieb.extend({ aufsicht: z.boolean() });
export type SettingsInput = z.infer<typeof SettingsInput>;

export async function loadSettings(db: Datenbank): Promise<CompanySettings> {
  const [e] = await db.select().from(einstellungen).where(eq(einstellungen.id, 1));
  // Die Migration legt die Zeile an; fehlt sie trotzdem, gelten die Vorgaben
  return e ?? { id: 1, ...LEERE_ANGABEN, aufsicht: false, geaendertAm: new Date(0) };
}

export async function saveSettings(db: Datenbank, input: SettingsInput, actor: string): Promise<CompanySettings> {
  const [saved] = await mitAkteur(db, actor, (tx) =>
    tx
      .insert(einstellungen)
      .values({ id: 1, ...input })
      .onConflictDoUpdate({ target: einstellungen.id, set: { ...input, geaendertAm: sql`now()` } })
      .returning(),
  );
  return saved!;
}
