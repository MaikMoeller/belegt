/*
 * Zuordnungsregeln für Korrespondenten, Tags und Dokumenttypen, nach dem Vorbild von Paperless-ngx
 * (src/documents/matching.py, Funktion matches und _split_match): ein Algorithmus, ein Text und „Groß- und
 * Kleinschreibung ignorieren“ (is_insensitive, Vorgabe an). Ausgewertet wird gegen Dateiname, Mailkopf und gelesenen
 * Text eines Dokuments. Das Ergebnis ist in Belegt immer nur ein Vorschlag.
 *
 * Wortgrenzen sind hier Unicode-fähig: \b in JavaScript kennt nur ASCII und sähe in „Müller“ eine Grenze vor dem ü.
 * Reguläre Ausdrücke laufen nicht hier, sondern mit Zeitlimit in einem eigenen Thread (server/matching/regex.ts).
 */

export const MATCH_ALGORITHMS = [
  "keiner",
  "irgendein_wort",
  "alle_woerter",
  "exakt",
  "regex",
  "unscharf",
  "automatisch",
] as const;
export type MatchAlgorithm = (typeof MATCH_ALGORITHMS)[number];

export interface MatchingRule {
  abgleich: MatchAlgorithm;
  abgleichText: string;
  /** Groß- und Kleinschreibung ignorieren (Paperless-ngx: is_insensitive) */
  grossKleinEgal: boolean;
}

/** Längster Text einer Regel; bei einem regulären Ausdruck begrenzt das auch, wie viel er sich vornehmen kann */
export const MAX_MATCHING_TEXT = 500;

/**
 * Längstes Muster für „unscharf“: Jedes Stück des Texts wird mit dem ganzen Muster verglichen (Aufwand Länge²), bei 500
 * Zeichen dauerte ein langer Text sonst Sekunden je Regel und Dokument
 */
export const MAX_FUZZY_TEXT = 100;

/** Ob die Länge des Texts zum Algorithmus passt (für die Prüfung beim Anlegen) */
export const isFuzzyShortEnough = (a: { abgleich?: MatchAlgorithm; abgleichText?: string }) =>
  a.abgleich !== "unscharf" || (a.abgleichText ?? "").trim().length <= MAX_FUZZY_TEXT;

/** Schwelle für „unscharf“ wie bei Paperless-ngx: rapidfuzz partial_ratio mit score_cutoff=90 */
export const FUZZY_THRESHOLD = 90;

const BOUNDARY_BEFORE = "(?<![\\p{L}\\p{N}_])";
const BOUNDARY_AFTER = "(?![\\p{L}\\p{N}_])";

const escapeRegex = (t: string) => t.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");

/**
 * Wörter einer Regel wie _split_match in Paperless-ngx: Leerraum trennt, Wörter in Anführungszeichen bleiben
 * zusammen, und Leerraum darin passt auf beliebigen Leerraum. Ergebnis: Muster für reguläre Ausdrücke.
 */
export function wordPatterns(text: string): string[] {
  return [...text.matchAll(/"([^"]+)"|(\S+)/g)]
    .map((t) => (t[1] ?? t[2] ?? "").trim().replace(/\s+/g, " "))
    .filter(Boolean)
    .map((w) => escapeRegex(w).replace(/ /g, "\\s+"));
}

const withBoundaries = (pattern: string, ignoreCase: boolean) =>
  new RegExp(`${BOUNDARY_BEFORE}${pattern}${BOUNDARY_AFTER}`, ignoreCase ? "iu" : "u");

/** Ähnlichkeit zweier Texte in Prozent wie rapidfuzz ratio: 100 · 2 · LCS / (Länge a + Länge b) (InDel-Abstand) */
export function similarity(a: string, b: string): number {
  if (!a.length && !b.length) return 100;
  const x = [...a];
  const y = [...b];
  let previous = new Array<number>(y.length + 1).fill(0);
  for (let i = 1; i <= x.length; i++) {
    const current = new Array<number>(y.length + 1).fill(0);
    for (let j = 1; j <= y.length; j++)
      current[j] = x[i - 1] === y[j - 1] ? previous[j - 1]! + 1 : Math.max(previous[j]!, current[j - 1]!);
    previous = current;
  }
  return (200 * previous[y.length]!) / (x.length + y.length);
}

/**
 * Höchstens so viele Zeichen des Dokuments prüft „unscharf“; mit MAX_UNSCHARF_TEXT bleibt eine Regel so unter einer
 * Viertelsekunde je Dokument. Absender, Firmen und Betreff stehen vorn (Dateiname, Mailkopf, Briefkopf).
 */
const FUZZY_SEARCH_LIMIT = 10_000;

/**
 * Teilähnlichkeit wie rapidfuzz partial_ratio: das Muster gegen jedes gleich lange Stück des Texts, das an einem
 * Wortanfang beginnt; der beste Wert zählt. Satzzeichen fallen vorher weg (wie in matching.py).
 */
export function partialSimilarity(pattern: string, text: string): number {
  const m = [...pattern];
  if (!m.length) return 0;
  const t = [...text.slice(0, FUZZY_SEARCH_LIMIT)];
  if (t.length <= m.length) return similarity(pattern, t.join(""));
  let best = 0;
  // Am Ende des Texts darf das Stück kürzer sein, wie bei partial_ratio
  for (let i = 0; i < t.length; i++) {
    if (i > 0 && !/\s/u.test(t[i - 1]!)) continue;
    if (/\s/u.test(t[i]!)) continue;
    const score = similarity(pattern, t.slice(i, i + m.length).join(""));
    if (score > best) best = score;
    if (best === 100) break;
  }
  return best;
}

const stripPunctuation = (t: string) => t.replace(/[^\p{L}\p{N}_\s]/gu, "");

/**
 * Ob eine Regel auf den Text passt; null bei „regex“ (das prüft server/matching/regex.ts mit Zeitlimit) und bei
 * „automatisch“ (das entscheidet der gelernte Klassifikator). Ein leerer Text trifft nie (wie in matching.py).
 */
export function matchesText(rule: MatchingRule, text: string): boolean | null {
  const pattern = rule.abgleichText.trim();
  if (rule.abgleich === "regex" || rule.abgleich === "automatisch") return null;
  if (!pattern || rule.abgleich === "keiner") return false;
  switch (rule.abgleich) {
    case "irgendein_wort":
      return wordPatterns(pattern).some((w) => withBoundaries(w, rule.grossKleinEgal).test(text));
    case "alle_woerter":
      return wordPatterns(pattern).every((w) => withBoundaries(w, rule.grossKleinEgal).test(text));
    case "exakt":
      return withBoundaries(escapeRegex(pattern), rule.grossKleinEgal).test(text);
    case "unscharf": {
      const normalizeCase = (t: string) => (rule.grossKleinEgal ? t.toLowerCase() : t);
      return (
        partialSimilarity(
          normalizeCase(stripPunctuation(pattern.slice(0, MAX_FUZZY_TEXT))),
          normalizeCase(stripPunctuation(text.slice(0, FUZZY_SEARCH_LIMIT)).replace(/\s+/g, " ")),
        ) >= FUZZY_THRESHOLD
      );
    }
  }
}

/** Ob ein regulärer Ausdruck gültig ist (für die Prüfung beim Anlegen); Flags wie bei der Auswertung */
export function isValidRegex(pattern: string): boolean {
  try {
    new RegExp(pattern, "u");
    return true;
  } catch {
    return false;
  }
}
