/** Product colours (Dec 28): plain helpers shared by the server and the forms. */

/** A colour as typed, tidied: trimmed, single spaces; empty = none. Compared without case. */
export function cleanColour(c: string | null | undefined): string | null {
  const s = (c ?? "").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, 60) : null;
}

export const sameColour = (a: string | null | undefined, b: string | null | undefined) =>
  (cleanColour(a) ?? "").toLowerCase() === (cleanColour(b) ?? "").toLowerCase();

/** Colour of pieces printed with these filament colours, in print order: "Black + Red". */
export function filamentColourName(colours: (string | null)[]): string | null {
  const seen: string[] = [];
  for (const c of colours.map(cleanColour)) if (c && !seen.some((x) => sameColour(x, c))) seen.push(c);
  return seen.length ? seen.join(" + ").slice(0, 60) : null;
}

export const NO_COLOUR = "No colour";
export const ANY_COLOUR = "Any colour";

/** Name of a product's stock item in one colour: "Racket holder · Black"; no colour = the product. */
export function colourStockName(productLabel: string, colour: string | null) {
  return colour ? `${productLabel} · ${colour}` : productLabel;
}
