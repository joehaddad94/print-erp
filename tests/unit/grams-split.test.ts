import { describe, expect, it } from "vitest";
import { gramsMatch, parseGcodeFile } from "@/lib/gcode";
import { fillGrams, gramsCheckMessage, splitEvenly, type GramsRow } from "@/components/recipes/grams-split";
import { syntheticPrusaGcode } from "../support/synthetic-gcode";

/** Dec 3, Joe's betta floater: a 5-up PrusaSlicer plate of 55.83 g with "Label objects" off. */
const PLATE = 55.83;
const auto = (qty: string, grams = ""): GramsRow => ({ qty, grams, gramsTyped: false });
const typed = (qty: string, grams: string): GramsRow => ({ qty, grams, gramsTyped: true });
const sum = (rows: GramsRow[]) => rows.reduce((s, r) => s + Number(r.qty) * Number(r.grams), 0);
const check = (rows: GramsRow[], plate = PLATE) =>
  gramsMatch(
    rows.map((r) => ({ qty: Number(r.qty) || 0, gramsPerPiece: Number(r.grams) || 0 })),
    plate,
  );
/** What happens when Joe changes row i's piece count: the same path as the form's update(). */
const setQty = (rows: GramsRow[], i: number, qty: string, plate = PLATE) =>
  fillGrams(
    rows.map((r, j) => (j === i ? { ...r, qty } : r)),
    plate,
  );

describe("grams per piece on a plate (Dec 3)", () => {
  it("one product: the plate's grams are shared by its pieces, and follow the piece count", () => {
    const rows = fillGrams([auto("1")], PLATE);
    expect(rows[0]!.grams).toBe("55.83");
    const five = setQty(rows, 0, "5");
    expect(five[0]!.grams).toBe("11.166");
    expect(check(five).ok).toBe(true);
    expect(setQty(five, 0, "3")[0]!.grams).toBe("18.61");
  });

  it("rounding: the pieces add up to the plate within a thousandth of a gram per piece", () => {
    for (const [plate, qty] of [
      [PLATE, 5],
      [10, 3],
      [8.47, 4],
      [100, 7],
      [0.5, 9],
    ] as const) {
      const rows = fillGrams([auto(String(qty))], plate);
      expect(Math.abs(sum(rows) - plate)).toBeLessThanOrEqual(qty * 0.0005 + 1e-9);
      expect(check(rows, plate).ok).toBe(true);
    }
  });

  it("pieces at 0 or empty: grams are left empty rather than dividing by zero", () => {
    expect(setQty([auto("1", "55.83")], 0, "0")[0]!.grams).toBe("");
    expect(setQty([auto("1", "55.83")], 0, "")[0]!.grams).toBe("");
    expect(setQty([auto("1", "55.83")], 0, "-2")[0]!.grams).toBe("");
    // And back again.
    expect(setQty(setQty([auto("1", "55.83")], 0, ""), 0, "5")[0]!.grams).toBe("11.166");
    expect(splitEvenly([auto("0")], PLATE)[0]!.grams).toBe("");
  });

  it("grams Joe typed stay as typed when the piece count changes; the check says so plainly", () => {
    const rows = setQty([typed("1", "55.83")], 0, "5");
    expect(rows[0]!.grams).toBe("55.83");
    const c = check(rows);
    expect(c.ok).toBe(false);
    expect(gramsCheckMessage(rows, c, PLATE)).toBe(
      "55.83 g is the whole plate. Grams per piece is for one piece: 55.83 g ÷ 5 = 11.17 g.",
    );
  });

  it("Split evenly replaces typed grams and keeps following the piece count", () => {
    const split = splitEvenly([typed("5", "55.83")], PLATE);
    expect(split[0]).toEqual(auto("5", "11.166"));
    expect(setQty(split, 0, "6")[0]!.grams).toBe("9.305");
  });

  it("several products, nothing typed: left empty (an even split would guess the cost split)", () => {
    const rows = fillGrams([auto("2"), auto("3")], 10);
    expect(rows.map((r) => r.grams)).toEqual(["", ""]);
    const c = check(rows, 10);
    expect(gramsCheckMessage(rows, c, 10)).toBe("The pieces add up to 0 g, but the plate uses 10 g: 10 g missing.");
  });

  it("several products: the rows not typed share what is left over, and follow every change", () => {
    let rows = [typed("2", "3"), auto("4")];
    rows = fillGrams(rows, 10);
    expect(rows[1]!.grams).toBe("1"); // (10 − 2 × 3) ÷ 4
    rows = setQty(rows, 0, "1", 10);
    expect(rows[1]!.grams).toBe("1.75"); // (10 − 3) ÷ 4
    expect(check(rows, 10).ok).toBe(true);
    // Three rows, one typed: the other two share the rest by piece.
    const three = fillGrams([typed("1", "4"), auto("2"), auto("1")], 10);
    expect(three.map((r) => r.grams)).toEqual(["4", "2", "2"]);
  });

  it("several products: typed grams over the plate leave nothing to share, and say how much too much", () => {
    const rows = fillGrams([typed("2", "8"), auto("1", "3")], 10);
    expect(rows[1]!.grams).toBe("");
    expect(gramsCheckMessage(rows, check(rows, 10), 10)).toBe(
      "The pieces add up to 16 g, but the plate only uses 10 g: 6 g too much.",
    );
  });

  it("several products split evenly stay even when a count changes", () => {
    const rows = splitEvenly([typed("2", "1"), auto("3")], 10);
    expect(rows.map((r) => r.grams)).toEqual(["2", "2"]);
    expect(setQty(rows, 1, "8", 10).map((r) => r.grams)).toEqual(["1", "1"]);
  });

  it("estimated grams (no grams in the file): a new total typed re-shares the grams", () => {
    const rows = fillGrams([auto("4")], 12);
    expect(rows[0]!.grams).toBe("3");
    expect(fillGrams(rows, 20)[0]!.grams).toBe("5"); // changeTotal
    expect(fillGrams([typed("4", "3")], 20)[0]!.grams).toBe("3");
  });

  it("an OK check reads as a sentence", () => {
    const rows = fillGrams([auto("5")], PLATE);
    expect(gramsCheckMessage(rows, check(rows), PLATE)).toBe("The pieces add up to 55.83 g, the plate uses 55.83 g.");
  });
});

describe("multi-material files: every spool's grams count (Dec 3)", () => {
  it("PrusaSlicer without a total line sums the per-extruder grams", async () => {
    const text = syntheticPrusaGcode({ totalGrams: 1 })
      .replace("; filament used [g] = 1", "; filament used [g] = 40.50, 15.33")
      .replace("; total filament used [g] = 1\n", "")
      .replace("; filament used [mm] = 2000.50", "; filament used [mm] = 2000.50, 1000.25");
    const g = await parseGcodeFile(new Blob([text]));
    expect(g.totalGrams).toBe(55.83);
    expect(g.totalMm).toBe(3000.75);
  });

  it("the total line wins when the file has one", async () => {
    const text = syntheticPrusaGcode({ totalGrams: 55.83 }).replace(
      "; filament used [g] = 55.83",
      "; filament used [g] = 40.50, 15.33",
    );
    expect((await parseGcodeFile(new Blob([text]))).totalGrams).toBe(55.83);
  });
});
