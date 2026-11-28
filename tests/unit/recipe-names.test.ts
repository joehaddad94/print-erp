import { describe, expect, it } from "vitest";
import { z } from "zod";
import { friendlyIssue, NAME_MAX, validate } from "@/server/form";
import { productSchema } from "@/server/products/schema";
import { importProblems, importSchema } from "@/server/recipes/schema";

// Joe's real file name (Nov 28): 95 characters, refused by the old 80-character limit.
const LONG = "betta_floater_v3.6_FINAL_V3SE_var0.12-0.20_PLA_200C_bed60_brim5_ow50_seamrear_scarf_flow1.00";

const payload = (over: Record<string, unknown> = {}) => ({
  fileUrl: "local:x.gcode",
  fileName: `${LONG}.gcode`,
  name: LONG,
  recipeGroup: null,
  changeNote: null,
  items: [
    { productId: null, newProductName: LONG, newProductKind: "product", objectName: null, qty: 1, gramsPerPiece: 5 },
  ],
  ...over,
});

describe("long recipe and product names", () => {
  it("N-01 a whole slicer file name saves as the recipe and product name", () => {
    expect(LONG.length).toBeGreaterThan(80);
    const r = importSchema.parse(payload());
    expect(r.name).toBe(LONG);
    expect(r.items[0]!.newProductName).toBe(LONG);
    expect(productSchema.parse({ name: LONG, kind: "product" }).name).toBe(LONG);
  });

  it("N-02 a name over the limit gets a plain message next to its field", () => {
    const tooLong = "x".repeat(NAME_MAX + 1);
    const r = importSchema.safeParse(payload({ name: tooLong }));
    expect(r.success).toBe(false);
    const p = importProblems(r.error!);
    expect(p.fieldErrors.name).toBe(`Keep the recipe name to ${NAME_MAX} characters or fewer`);
    expect(p.error).toBe("Check the highlighted fields.");
  });

  it("N-03 item problems are keyed by item, for the field on screen", () => {
    const r = importSchema.safeParse(
      payload({ items: [{ productId: null, newProductName: "A", objectName: null, qty: 0, gramsPerPiece: 5 }] }),
    );
    expect(importProblems(r.error!).fieldErrors["items.0.qty"]).toBeDefined();
  });
});

describe("no raw Zod text on forms", () => {
  it("N-04 a check without its own wording reads as plain words", () => {
    const schema = z.object({ note: z.string().max(5), count: z.number().max(3), tags: z.array(z.string()).min(1) });
    const v = validate(schema, { note: "too long", count: 9, tags: [] } as never);
    expect(v.ok).toBe(false);
    const errs = !v.ok ? v.state.fieldErrors! : {};
    expect(errs.note).toBe("Keep it to 5 characters or fewer");
    expect(errs.count).toBe("Enter 3 or less");
    expect(errs.tags).toBe("Add at least one");
    for (const m of Object.values(errs)) expect(m).not.toMatch(/Too big|Too small|Invalid input|expected/);
  });

  it("N-05 a schema's own message still wins", () => {
    const r = z.string().max(2, "Two letters only").safeParse("abc");
    expect(r.error!.issues[0]!.message).toBe("Two letters only");
    expect(friendlyIssue({ code: "unknown" })).toBeUndefined();
  });
});
