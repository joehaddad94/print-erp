import type { ColourPart } from "./gcode/types";

/**
 * One part of a plate on one filament, in print order (Joe, Dec 4): e.g. a padel blade printed
 * 29.5 g black, then 13.5 g wood, then 31.5 g red. `filamentId` null = not chosen yet.
 * `fromZ` is the height the part starts at, from the file (null = from the bed, or typed by Joe).
 */
export type FilamentSplitLine = { grams: number; filamentId: number | null; fromZ?: number | null };

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Pure: lines scaled so they add up to `total`; the last line takes the rounding. */
export function scaleSplit(lines: FilamentSplitLine[], total: number): FilamentSplitLine[] {
  const sum = lines.reduce((s, l) => s + l.grams, 0);
  if (!lines.length || sum <= 0 || Math.abs(sum - total) < 0.005) return lines.map((l) => ({ ...l }));
  const out = lines.map((l) => ({ ...l, grams: r2((l.grams * total) / sum) }));
  const rest = out.slice(0, -1).reduce((s, l) => s + l.grams, 0);
  out[out.length - 1]!.grams = r2(total - rest);
  return out;
}

/**
 * Pure: a recipe's filament per part. Joe's saved split wins; else the file's colour changes with
 * no filament chosen; else one line for the whole plate. Scaled to the plate's grams, so an
 * "actual grams" override moves every part in proportion.
 */
export function recipeSplit(r: {
  colourChanges: ColourPart[] | null;
  filamentSplit: FilamentSplitLine[] | null;
  plateGrams: number | null;
}): FilamentSplitLine[] {
  const base: FilamentSplitLine[] = r.filamentSplit?.length
    ? r.filamentSplit
    : (r.colourChanges ?? []).map((c) => ({ grams: c.grams, filamentId: null, fromZ: c.fromZ }));
  if (r.plateGrams == null || r.plateGrams <= 0) return base.map((l) => ({ ...l }));
  if (!base.length) return [{ grams: r.plateGrams, filamentId: null, fromZ: null }];
  return scaleSplit(base, r.plateGrams);
}

/** Pure: grams per filament, in the order each filament first appears (D10: one job line each). */
export function gramsByFilament(
  lines: { grams: number; filamentId: number }[],
): { filamentId: number; grams: number }[] {
  const out: { filamentId: number; grams: number }[] = [];
  for (const l of lines) {
    const hit = out.find((o) => o.filamentId === l.filamentId);
    if (hit) hit.grams = r2(hit.grams + l.grams);
    else out.push({ filamentId: l.filamentId, grams: r2(l.grams) });
  }
  return out;
}

/** Short label of where a part starts: "From the bed" or "From 2.6 mm". */
export function partStart(l: FilamentSplitLine, i: number): string {
  if (i === 0) return "From the bed";
  return l.fromZ != null ? `From ${Number(l.fromZ.toFixed(2))} mm` : "Added by you";
}

/** Pure: a saved split as one line for Change history: "29.5 g filament #3 + 13.5 g (none)". */
export function describeSplit(v: unknown): string | null {
  if (!Array.isArray(v) || !v.every((x) => x && typeof x === "object" && "grams" in x)) return null;
  return (v as FilamentSplitLine[])
    .map(
      (l) =>
        `${Number(Number(l.grams).toFixed(2))} g ${l.filamentId != null ? `filament #${l.filamentId}` : "(no filament)"}`,
    )
    .join(" + ");
}
