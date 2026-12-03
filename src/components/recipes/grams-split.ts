export const num = (s: string) => Number(s.replace(/,/g, ""));
export const round = (n: number | null, dp = 3) => (n == null ? "" : Number(n.toFixed(dp)).toString());

/** The part of a plate row that the grams check uses; values are the inputs' text. */
export type GramsRow = {
  qty: string;
  grams: string;
  /** Joe typed this row's grams; otherwise the app fills it from what's left of the plate. */
  gramsTyped: boolean;
};

/**
 * Grams per piece the app fills in: the plate's grams minus what Joe typed, shared by the pieces of
 * the rows he hasn't typed (Dec 3: a 5-up plate is 55.83 g ÷ 5, not 55.83 g each). With several
 * products and nothing typed yet it leaves them empty: an even split would be a guess at the cost
 * split, so that is one click ("Split evenly") instead. Once split evenly, it stays even when a
 * piece count changes.
 */
export function fillGrams<R extends GramsRow>(rows: R[], plateGrams: number): R[] {
  const auto = rows.filter((r) => !r.gramsTyped);
  if (!auto.length || !(plateGrams > 0)) return rows;
  if (rows.length > 1 && auto.length === rows.length)
    return rows.every((r) => r.grams !== "") ? splitEvenly(rows, plateGrams) : rows;
  const typed = rows.reduce((s, r) => (r.gramsTyped ? s + (num(r.qty) || 0) * (num(r.grams) || 0) : s), 0);
  const pieces = auto.reduce((n, r) => n + (num(r.qty) > 0 ? num(r.qty) : 0), 0);
  const each = pieces > 0 ? (plateGrams - typed) / pieces : 0;
  const grams = each > 0 ? round(each) : "";
  return rows.map((r) => (r.gramsTyped || r.grams === grams ? r : { ...r, grams }));
}

/** "Split evenly": every piece on the plate gets the same share, whatever was typed. */
export function splitEvenly<R extends GramsRow>(rows: R[], plateGrams: number): R[] {
  const pieces = rows.reduce((n, r) => n + (num(r.qty) > 0 ? num(r.qty) : 0), 0);
  if (!(plateGrams > 0) || pieces <= 0) return rows;
  return rows.map((r) => ({ ...r, gramsTyped: false, grams: round(plateGrams / pieces) }));
}

const g = (n: number) => `${round(n, 2)} g`;

/**
 * The grams check in plain words. Its most common cause, the whole plate's grams typed as one
 * piece's, is named outright, with the grams one piece should be.
 */
export function gramsCheckMessage(
  rows: GramsRow[],
  check: { ok: boolean; sum: number; gap: number },
  plateGrams: number,
): string {
  if (check.ok) return `The pieces add up to ${g(check.sum)}, the plate uses ${g(plateGrams)}.`;
  const pieces = rows.reduce((n, r) => n + (num(r.qty) > 0 ? num(r.qty) : 0), 0);
  const only = rows.length === 1 ? rows[0]! : null;
  if (only && pieces > 1 && Math.abs(num(only.grams) - plateGrams) <= Math.max(0.01, plateGrams * 0.02))
    return `${g(num(only.grams))} is the whole plate. Grams per piece is for one piece: ${g(plateGrams)} ÷ ${pieces} = ${g(plateGrams / pieces)}.`;
  return check.gap > 0
    ? `The pieces add up to ${g(check.sum)}, but the plate only uses ${g(plateGrams)}: ${g(check.gap)} too much.`
    : `The pieces add up to ${g(check.sum)}, but the plate uses ${g(plateGrams)}: ${g(-check.gap)} missing.`;
}
