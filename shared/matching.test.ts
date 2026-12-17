import { describe, expect, it } from "vitest";
import {
  isValidRegex,
  type MatchingRule,
  matchesText,
  partialSimilarity,
  similarity,
  wordPatterns,
} from "./matching.ts";

const rule = (algorithm: MatchingRule["abgleich"], matchText: string, ignoreCase = true): MatchingRule => ({
  abgleich: algorithm,
  abgleichText: matchText,
  grossKleinEgal: ignoreCase,
});

describe("Zuordnungsregeln", () => {
  it("teilt Wörter wie Paperless-ngx, Anführungszeichen halten zusammen", () => {
    expect(wordPatterns('  some random  words "with   quotes  " and   spaces')).toEqual([
      "some",
      "random",
      "words",
      "with\\s+quotes",
      "and",
      "spaces",
    ]);
  });

  it("keiner trifft nie, ein leerer Text auch nicht", () => {
    expect(matchesText(rule("keiner", "telekom"), "Telekom")).toBe(false);
    expect(matchesText(rule("irgendein_wort", "   "), "Telekom")).toBe(false);
  });

  it("irgendein Wort: eines genügt, nur ganze Wörter", () => {
    const r = rule("irgendein_wort", "telekom vodafone");
    expect(matchesText(r, "Rechnung der Vodafone GmbH")).toBe(true);
    expect(matchesText(r, "Rechnung der Telekomik")).toBe(false);
    expect(matchesText(r, "nichts davon")).toBe(false);
  });

  it("alle Wörter: jedes muss vorkommen, in beliebiger Reihenfolge", () => {
    const r = rule("alle_woerter", 'rechnung "Telekom Deutschland"');
    expect(matchesText(r, "Telekom   Deutschland GmbH, Ihre Rechnung")).toBe(true);
    expect(matchesText(r, "Telekom Deutschland, Ihr Angebot")).toBe(false);
  });

  it("exakt: die ganze Zeichenfolge als Wortgruppe, Sonderzeichen wörtlich", () => {
    const r = rule("exakt", "Muster (GmbH) & Co.");
    expect(matchesText(r, "Von Muster (GmbH) & Co. KG")).toBe(true);
    expect(matchesText(r, "Von Muster GmbH & Co.")).toBe(false);
    expect(matchesText(rule("exakt", "Strom Gas"), "Gas Strom")).toBe(false);
  });

  it("Groß- und Kleinschreibung: Vorgabe ignorieren, sonst genau", () => {
    expect(matchesText(rule("irgendein_wort", "TELEKOM"), "telekom")).toBe(true);
    expect(matchesText(rule("irgendein_wort", "TELEKOM", false), "telekom")).toBe(false);
    expect(matchesText(rule("irgendein_wort", "Telekom", false), "Telekom")).toBe(true);
  });

  it("Umlaute: Wortgrenzen und Groß- und Kleinschreibung auch für ä, ö, ü und ß", () => {
    expect(matchesText(rule("irgendein_wort", "MÜLLER"), "Bäckerei müller")).toBe(true);
    // \b in JavaScript sähe vor dem ü eine Wortgrenze; hier nicht
    expect(matchesText(rule("irgendein_wort", "M"), "Müller")).toBe(false);
    expect(matchesText(rule("exakt", "Straße"), "Hauptstraße 1")).toBe(false);
    expect(matchesText(rule("exakt", "Straße"), "Straße 1")).toBe(true);
    expect(matchesText(rule("alle_woerter", "Öl Ärger", false), "Öl und Ärger")).toBe(true);
  });

  it("regex und automatisch entscheidet nicht diese Funktion", () => {
    expect(matchesText(rule("regex", "tele.*"), "Telekom")).toBeNull();
    expect(matchesText(rule("automatisch", ""), "Telekom")).toBeNull();
    expect(isValidRegex("tele(kom|fon)")).toBe(true);
    expect(isValidRegex("tele(kom")).toBe(false);
  });

  it("unscharf: Ähnlichkeit wie rapidfuzz ratio und partial_ratio", () => {
    expect(similarity("abc", "abc")).toBe(100);
    expect(similarity("abcd", "abce")).toBe(75);
    expect(similarity("", "")).toBe(100);
    expect(partialSimilarity("telekom", "ihre telekom rechnung")).toBe(100);
    expect(partialSimilarity("telekom", "ab")).toBeLessThan(50);
    // Am Ende des Texts zählt auch ein kürzeres Stück
    expect(partialSimilarity("mobilfunk vertrag", "ihre mobilfunkvertrag")).toBeGreaterThan(90);
  });

  it("unscharf: ein Tippfehler trifft, ein anderes Wort nicht; Satzzeichen zählen nicht", () => {
    const r = rule("unscharf", "Telekom Deutschland");
    expect(matchesText(r, "Rechnung der Telekon Deutschland GmbH")).toBe(true);
    expect(matchesText(r, "Rechnung der TELEKOM-DEUTSCHLAND GmbH")).toBe(true);
    expect(matchesText(r, "Rechnung der Stadtwerke Musterstadt")).toBe(false);
    expect(matchesText(rule("unscharf", "Telekom Deutschland", false), "telekom deutschland")).toBe(false);
    expect(matchesText(rule("unscharf", "Müller Bäckerei"), "Mueller Baeckerei")).toBe(false);
    expect(matchesText(rule("unscharf", "Müller Bäckerei"), "Mülller Bäckerei")).toBe(true);
  });

  it("unscharf: bleibt schnell bei langem Muster und langem Text, und trifft am Anfang des Texts", () => {
    // Ein Muster aus der Zeit vor der Grenze (500 Zeichen) gegen einen Text mit 25 000 Wortanfängen
    const longRule = rule("unscharf", "ab ".repeat(166));
    const start = performance.now();
    expect(matchesText(longRule, "x ".repeat(25_000))).toBe(false);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(matchesText(rule("unscharf", "Telekom Deutschland"), `Telekon Deutschland ${"x ".repeat(25_000)}`)).toBe(
      true,
    );
  });
});
