import { describe, expectTypeOf, it } from "vitest";
import type { Serialized } from "./serialized.ts";

describe("Serialized", () => {
  it("macht Date zum String", () => {
    expectTypeOf<Serialized<Date>>().toEqualTypeOf<string>();
    expectTypeOf<Serialized<{ am: Date }>>().toEqualTypeOf<{ am: string }>();
  });

  it("behält null und optionale Felder", () => {
    expectTypeOf<Serialized<{ am: Date | null; bis?: Date }>>().toEqualTypeOf<{
      am: string | null;
      bis?: string;
    }>();
  });

  it("geht rekursiv durch Objekte und Arrays", () => {
    expectTypeOf<Serialized<{ laeufe: { am: Date; ok: boolean }[]; tupel: Date[][] }>>().toEqualTypeOf<{
      laeufe: { am: string; ok: boolean }[];
      tupel: string[][];
    }>();
  });

  it("lässt Zahlen, Strings, Wahrheitswerte und Literale unverändert", () => {
    expectTypeOf<Serialized<{ n: number; s: "a" | "b"; b: boolean; u: undefined }>>().toEqualTypeOf<{
      n: number;
      s: "a" | "b";
      b: boolean;
      u: undefined;
    }>();
  });
});
