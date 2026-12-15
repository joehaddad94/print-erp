import { describe, expect, it } from "vitest";
import { printAgainPlan } from "@/lib/filament-split";

const split3 = [
  { grams: 29.5, filamentId: null, fromZ: null },
  { grams: 13.5, filamentId: null, fromZ: 2.6 },
  { grams: 31.5, filamentId: null, fromZ: 8 },
];

describe("printAgainPlan (Print again, Dec 15)", () => {
  it("one filament: picks the old job's filament", () => {
    expect(
      printAgainPlan({
        sameVersion: true,
        split: [{ grams: 40, filamentId: null }],
        jobParts: null,
        jobLines: [{ filamentId: 7, grams: 40 }],
      }),
    ).toEqual({ parts: null, filamentId: 7 });
  });

  it("same version: reuses the parts as started, grams included, with the file's heights", () => {
    const plan = printAgainPlan({
      sameVersion: true,
      split: split3,
      jobParts: [
        { filamentId: 1, grams: 30 },
        { filamentId: 2, grams: 13.5 },
        { filamentId: 3, grams: 31.5 },
      ],
      jobLines: [],
    });
    expect(plan.parts).toEqual([
      { grams: 30, filamentId: 1, fromZ: null },
      { grams: 13.5, filamentId: 2, fromZ: 2.6 },
      { grams: 31.5, filamentId: 3, fromZ: 8 },
    ]);
  });

  it("newer version: takes its grams, and the old filaments when the part count matches", () => {
    const plan = printAgainPlan({
      sameVersion: false,
      split: split3,
      jobParts: [
        { filamentId: 1, grams: 1 },
        { filamentId: 2, grams: 1 },
        { filamentId: 3, grams: 1 },
      ],
      jobLines: [],
    });
    expect(plan.parts!.map((p) => [p.grams, p.filamentId])).toEqual([
      [29.5, 1],
      [13.5, 2],
      [31.5, 3],
    ]);
  });

  it("newer version with colour changes, old job on one filament: every part gets it", () => {
    const plan = printAgainPlan({
      sameVersion: false,
      split: split3,
      jobParts: null,
      jobLines: [{ filamentId: 4, grams: 70 }],
    });
    expect(plan.parts!.every((p) => p.filamentId === 4)).toBe(true);
  });

  it("the recipe's saved filaments win over a guess", () => {
    const plan = printAgainPlan({
      sameVersion: false,
      split: [
        { grams: 10, filamentId: 9 },
        { grams: 5, filamentId: null },
      ],
      jobParts: null,
      jobLines: [{ filamentId: 4, grams: 15 }],
    });
    expect(plan.parts!.map((p) => p.filamentId)).toEqual([9, 4]);
  });

  it("old two-filament job (colour added by hand) on the same version: its lines become the parts", () => {
    const plan = printAgainPlan({
      sameVersion: true,
      split: [{ grams: 60, filamentId: null }],
      jobParts: null,
      jobLines: [
        { filamentId: 1, grams: 40 },
        { filamentId: 2, grams: 20 },
      ],
    });
    expect(plan.parts).toEqual([
      { grams: 40, filamentId: 1, fromZ: null },
      { grams: 20, filamentId: 2, fromZ: null },
    ]);
  });
});
