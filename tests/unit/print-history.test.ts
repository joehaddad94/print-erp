import { describe, expect, it } from "vitest";
import { describePrintEdit } from "@/lib/printing/history";

/** Audit Dec 30: the print page showed "job cost usd 0.6152 → 0.6510666724999999". */
describe("a print's history lines", () => {
  const row = (field: string, oldValue: unknown, newValue: unknown, tableName = "print_jobs") => ({
    tableName,
    field,
    oldValue,
    newValue,
  });
  it("plain labels and rounded values", () => {
    expect(describePrintEdit(row("job_cost_usd", 0.6152, 0.6510666724999999))).toEqual({
      label: "Job cost",
      from: "$0.62",
      to: "$0.65",
    });
    expect(describePrintEdit(row("hours", 1.5, 1.75))).toEqual({ label: "Print time", from: "1.5 h", to: "1.75 h" });
    expect(describePrintEdit(row("stopped_at_pct", 100, 40))?.to).toBe("40%");
    expect(describePrintEdit(row("power_cut", false, true))).toMatchObject({ from: "No", to: "Yes" });
    expect(describePrintEdit(row("hours_source", "gcode_estimate", "entered"))?.to).toBe("Entered by you");
  });
  it("derived numbers are left out", () => {
    for (const f of ["waste_cost_usd", "unit_cost_usd", "cost_share_usd", "grams_share", "grams_source"])
      expect(describePrintEdit(row(f, 1, 2, "print_job_items"))).toBeNull();
  });
  it("plate and filament lines carry their name; products show by name", () => {
    expect(describePrintEdit({ ...row("qty_good", 4, 3, "print_job_items"), lineName: "Croix" })).toEqual({
      label: "Good pieces · Croix",
      from: "4",
      to: "3",
    });
    expect(
      describePrintEdit({ ...row("product_id", 1, 2, "print_job_items"), productNames: { 1: "Croix", 2: "Cross" } }),
    ).toEqual({ label: "Product", from: "Croix", to: "Cross" });
    expect(describePrintEdit(row("grams_used", 20, 22.456, "print_job_filaments"))?.to).toBe("22.5 g");
  });
  it("no line when the shown value didn't change", () => {
    expect(describePrintEdit(row("job_cost_usd", 0.651, 0.6512))).toBeNull();
  });
});
