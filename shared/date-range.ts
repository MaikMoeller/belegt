/*
 * Zeitraum für den Datumsfilter des Archivs. Die Schnellwahl steht relativ in der Ansicht („letzte 30 Tage“), damit
 * eine gespeicherte Ansicht morgen noch dasselbe meint; erst die Abfrage macht daraus feste Tage.
 */

export const DATE_KINDS = ["entstanden", "eingegangen"] as const;
export type DateKind = (typeof DATE_KINDS)[number];

export const DATE_RANGES = ["", "7t", "30t", "jahr", "vorjahr", "eigen"] as const;
export type DateRange = (typeof DATE_RANGES)[number];

const isoDate = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Erster und letzter Tag eines Zeitraums, beide eingeschlossen; leer, wo keine Grenze gilt */
export function dateRangeBounds(
  range: DateRange,
  custom: { von: string; bis: string },
  today = new Date(),
): { von: string; bis: string } {
  const year = today.getFullYear();
  const daysAgo = (n: number) => isoDate(new Date(year, today.getMonth(), today.getDate() - n));
  switch (range) {
    case "7t":
      return { von: daysAgo(6), bis: isoDate(today) };
    case "30t":
      return { von: daysAgo(29), bis: isoDate(today) };
    case "jahr":
      return { von: `${year}-01-01`, bis: `${year}-12-31` };
    case "vorjahr":
      return { von: `${year - 1}-01-01`, bis: `${year - 1}-12-31` };
    case "eigen":
      return custom;
    default:
      return { von: "", bis: "" };
  }
}
