import { describe, expect, it } from "vitest";
import { stockItems } from "@/db/schema";
import { setPassword } from "@/server/auth/service";
import { adjustStock } from "@/server/stock/adjust";
import { movementsOf, recordMovement } from "@/server/stock/ledger";
import { setupTestDb } from "./helpers";

const { db } = setupTestDb();

describe("Stock item movements list (Joe, Jan 2)", () => {
  it("lists every in and out newest first, with the running total and the weigh-in reason", async () => {
    const joe = await setPassword(db, "joe", "correct horse battery");
    const [f] = await db
      .insert(stockItems)
      .values({ name: "PLA Black", type: "filament", unit: "grams", emptySpoolWeightG: 200 })
      .returning();
    const id = f!.id;
    await db.transaction(async (tx) => {
      await recordMovement(tx, {
        stockItemId: id,
        amount: 1000,
        reason: "purchase",
        unitCostUsd: 0.02,
        movedAt: new Date("2026-12-01T10:00:00Z"),
      });
      await recordMovement(tx, {
        stockItemId: id,
        amount: -120,
        reason: "print",
        movedAt: new Date("2026-12-02T10:00:00Z"),
      });
    });
    await adjustStock(db, { stockItemId: id, mode: "count", count: 850, reason: "Counted", note: null }, joe);
    const m = await movementsOf(db, id);
    expect(m.map((x) => [x.what, x.amount, x.after])).toEqual([
      ["Counted", -30, 850],
      ["Used in print", -120, 880],
      ["Bought", 1000, 1000],
    ]);
    expect(m[0]!.source).toBe("Counted");
    expect(m[2]!.href).toBeNull();
  });
});
