import { describe, expect, it } from "vitest";
import { colourParts, createMotionScanner, parseGcodeFile } from "@/lib/gcode";
import { describeSplit, gramsByFilament, recipeSplit, scaleSplit } from "@/lib/filament-split";
import { syntheticColourGcode, syntheticGcode } from "../support/synthetic-gcode";

const blob = (text: string) => new Blob([text]);
const grams = (parts: { grams: number }[]) => parts.map((p) => p.grams);

/** Joe, Dec 4: Racket v1.3, split at the colour-change pauses. */
const BLADE = [29.5, 13.5, 31.5];
const HANDLE = [17.5, 1.2, 16.1];

describe("colour changes in a file (Dec 4)", () => {
  it("blade: three parts with Joe's grams, adding up to the file's total", async () => {
    const g = await parseGcodeFile(blob(syntheticColourGcode({ parts: BLADE })));
    expect(g.totalGrams).toBe(74.5);
    expect(grams(g.colourChanges)).toEqual(BLADE);
    expect(g.colourChanges[0]!.fromZ).toBeNull();
    expect(g.colourChanges[1]!.fromZ).toBeCloseTo(2.2, 5);
    expect(g.colourChanges[2]!.fromZ).toBeCloseTo(4.2, 5);
  });

  it("handle: a 1.2 g stripe between two wood parts stays its own part", async () => {
    const g = await parseGcodeFile(blob(syntheticColourGcode({ parts: HANDLE })));
    expect(grams(g.colourChanges)).toEqual(HANDLE);
  });

  it.each([
    ["PrusaSlicer colour change", [";COLOR_CHANGE,T0,#FF0000", "M600"]],
    ["PrusaSlicer pause", [";PAUSE_PRINT", "M601"]],
    ["Orca / Creality Print pause comment", ["; PAUSE_PRINT", "M400", "PAUSE"]],
    ["Cura Pause at height (M0)", [";TYPE:CUSTOM", ";added code by post processing", "M0"]],
    ["Cura Pause at height (M25)", ["M25"]],
    ["Klipper macro", ["FILAMENT_CHANGE"]],
    ["OctoPrint", ["@pause"]],
  ])("%s counts once per change", async (_name, stop) => {
    const g = await parseGcodeFile(blob(syntheticColourGcode({ parts: BLADE, stop })));
    expect(grams(g.colourChanges)).toEqual(BLADE);
  });

  it("tool changes (multi-material) split too; the first T0 before printing does not", () => {
    const s = createMotionScanner();
    for (const l of ["T0", "M83", "G1 X1 E10", "T1", "G1 X2 E30", "T1", "G1 X3 E10", "T0", "G1 X4 E50"]) s.line(l);
    const parts = s.totals().segments!;
    expect(parts.map((p) => [p.tool, p.mm])).toEqual([
      [0, 10],
      [1, 40],
      [0, 50],
    ]);
  });

  it("a file with one filament has no parts; a stop before any printing is ignored", async () => {
    expect(
      (await parseGcodeFile(blob(syntheticGcode({ objects: [{ name: "a.stl", ids: ["1"] }], totalGrams: 9 }))))
        .colourChanges,
    ).toEqual([]);
    const s = createMotionScanner();
    for (const l of ["M83", "M600", "G1 X1 E100", "M600"]) s.line(l);
    expect(colourParts(s.totals(), 10)).toEqual([]);
  });

  it("rounding goes to the last part, so parts always add up", () => {
    const parts = colourParts(
      {
        extrudedMm: 3,
        seconds: 0,
        moves: 0,
        maxZ: 0,
        segments: [1, 1, 1].map((mm) => ({ mm, fromZ: null, tool: null })),
      },
      10,
    );
    expect(grams(parts)).toEqual([3.3, 3.3, 3.4]);
  });
});

describe("filament per part on a recipe", () => {
  const changes = BLADE.map((g, i) => ({ grams: g, fromZ: i ? i * 2 : null, tool: null }));

  it("the file's parts with no filament, until Joe chooses", () => {
    const s = recipeSplit({ colourChanges: changes, filamentSplit: null, plateGrams: 74.5 });
    expect(s.map((l) => [l.grams, l.filamentId])).toEqual([
      [29.5, null],
      [13.5, null],
      [31.5, null],
    ]);
  });

  it("actual grams move every part in proportion", () => {
    expect(grams(recipeSplit({ colourChanges: changes, filamentSplit: null, plateGrams: 80 }))).toEqual([
      31.68, 14.5, 33.82,
    ]);
    expect(grams(scaleSplit([{ grams: 1, filamentId: 1 }], 5))).toEqual([5]);
  });

  it("one filament all the way: one line for the plate", () => {
    expect(recipeSplit({ colourChanges: [], filamentSplit: null, plateGrams: 29.22 })).toEqual([
      { grams: 29.22, filamentId: null, fromZ: null },
    ]);
  });

  it("each filament's grams are added up for the print (wood used twice in the handle)", () => {
    expect(
      gramsByFilament([
        { filamentId: 7, grams: 17.5 },
        { filamentId: 2, grams: 1.2 },
        { filamentId: 7, grams: 16.1 },
      ]),
    ).toEqual([
      { filamentId: 7, grams: 33.6 },
      { filamentId: 2, grams: 1.2 },
    ]);
  });

  it("Change history shows a split in words", () => {
    expect(
      describeSplit([
        { grams: 29.5, filamentId: 3 },
        { grams: 45, filamentId: null },
      ]),
    ).toBe("29.5 g filament #3 + 45 g (no filament)");
    expect(describeSplit({ a: 1 })).toBeNull();
  });
});
