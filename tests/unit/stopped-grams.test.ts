import { describe, expect, it } from "vitest";
import { stoppedGrams } from "@/server/printing/compute";

/** Joe, Dec 30: a print stopped early used its colours in print order. */
describe("stopped early: grams per filament", () => {
  const lines = [
    { id: 1, plannedGrams: 61 }, // black: parts 1 and 3
    { id: 2, plannedGrams: 13.5 }, // red: part 2
  ];
  const parts = [
    { lineId: 1, grams: 29.5 },
    { lineId: 2, grams: 13.5 },
    { lineId: 1, grams: 31.5 },
  ];
  it("40% of the blade is black only, plus the start of the red", () => {
    const g = stoppedGrams(lines, parts, 40);
    expect(g.get(1)).toBeCloseTo(29.5, 6);
    expect(g.get(2)).toBeCloseTo(0.3, 6);
  });
  it("80% has all the red and part of the second black", () => {
    const g = stoppedGrams(lines, parts, 80);
    expect(g.get(2)).toBeCloseTo(13.5, 6);
    expect(g.get(1)! + g.get(2)!).toBeCloseTo(74.5 * 0.8, 6);
  });
  it("100%, one filament, or no known order: every line by the %", () => {
    expect([...stoppedGrams(lines, parts, 100).values()]).toEqual([61, 13.5]);
    expect([...stoppedGrams([{ id: 1, plannedGrams: 50 }], null, 40).values()]).toEqual([20]);
    expect([...stoppedGrams(lines, null, 40).values()]).toEqual([24.4, 5.4]);
    expect([...stoppedGrams(lines, [{ lineId: 9, grams: 10 }], 40).values()]).toEqual([24.4, 5.4]);
  });
  it("parts that add up to a different total are scaled to the lines", () => {
    const g = stoppedGrams(
      lines,
      parts.map((p) => ({ ...p, grams: p.grams * 2 })),
      40,
    );
    expect(g.get(1)).toBeCloseTo(29.5, 6);
    expect(g.get(2)).toBeCloseTo(0.3, 6);
  });
});
