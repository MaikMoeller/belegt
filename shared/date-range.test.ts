import { describe, expect, it } from "vitest";
import { dateRangeBounds } from "./date-range.ts";

const today = new Date(2026, 2, 3); // 3. März 2026
const custom = { von: "2020-01-01", bis: "" };

describe("zeitraumGrenzen", () => {
  it("zählt den heutigen Tag mit und geht über Monatsgrenzen", () => {
    expect(dateRangeBounds("7t", custom, today)).toEqual({ von: "2026-02-25", bis: "2026-03-03" });
    expect(dateRangeBounds("30t", custom, today)).toEqual({ von: "2026-02-02", bis: "2026-03-03" });
  });

  it("kennt dieses und letztes Jahr", () => {
    expect(dateRangeBounds("jahr", custom, today)).toEqual({ von: "2026-01-01", bis: "2026-12-31" });
    expect(dateRangeBounds("vorjahr", custom, today)).toEqual({ von: "2025-01-01", bis: "2025-12-31" });
  });

  it("nimmt beim eigenen Zeitraum die Eingaben und ohne Zeitraum keine Grenze", () => {
    expect(dateRangeBounds("eigen", custom, today)).toEqual(custom);
    expect(dateRangeBounds("", custom, today)).toEqual({ von: "", bis: "" });
  });
});
