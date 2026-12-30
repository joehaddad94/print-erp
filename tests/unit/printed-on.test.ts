import { describe, expect, it } from "vitest";
import { parsePrintedOn, printedOnValue } from "@/lib/printing/printed-on";

/** Joe, Dec 30: "Printed on" at Start is typed in Lebanon time. */
describe("Printed on (Lebanon time)", () => {
  it("winter is UTC+2, summer UTC+3", () => {
    expect(parsePrintedOn("2026-12-28T10:15")!.toISOString()).toBe("2026-12-28T08:15:00.000Z");
    expect(parsePrintedOn("2026-07-10T10:15")!.toISOString()).toBe("2026-07-10T07:15:00.000Z");
  });
  it("round-trips to the field's value", () => {
    for (const v of ["2026-12-28T10:15", "2026-07-10T23:59", "2026-01-01T00:00"])
      expect(printedOnValue(parsePrintedOn(v)!)).toBe(v);
  });
  it("refuses what isn't a date and time", () => {
    for (const v of ["", "2026-12-28", "2026-02-30T10:00", "2026-13-01T10:00", "yesterday", "2026-12-28T24:00"])
      expect(parsePrintedOn(v)).toBeNull();
  });
});
