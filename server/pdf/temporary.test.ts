import { expect, it } from "vitest";
import { isTransientPdfError } from "./reader.ts";

it("hält einen vollen Datenträger für vorübergehend, auch als Meldung aus einem Kindprozess, einen Fehler der Datei nicht", () => {
  const full = "ENOSPC: no space left on device, write";
  expect(isTransientPdfError(Object.assign(new Error(full), { code: "ENOSPC" }))).toBe(true);
  expect(isTransientPdfError(new Error(full))).toBe(true);
  expect(isTransientPdfError(new Error("Archivfassung zu groß"))).toBe(false);
});
