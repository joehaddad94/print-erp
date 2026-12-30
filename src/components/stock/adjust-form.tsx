"use client";

import { useState } from "react";
import { ActionForm, useFieldState } from "@/components/form/action-form";
import { NumberField, SelectField, TextField } from "@/components/form/fields";
import { Card, KeyValues, Panel } from "@/components/ui";
import { Segmented } from "@/components/ui/segmented";
import { SearchPicker } from "@/components/ui/search-picker";
import { formatMoney } from "@/lib/money";
import { adjustStockAction } from "@/server/stock/actions";

export type AdjustItem = {
  id: number;
  name: string;
  type: "filament" | "consumable" | "printed_part" | "finished_product" | "machine_part" | "other";
  unit: "grams" | "pieces";
  onHand: number;
  avgCostUsd: number | null;
  emptySpoolWeightG: number | null;
};

const TYPE = {
  filament: "Filament",
  consumable: "Packaging",
  printed_part: "Part",
  finished_product: "Product",
  machine_part: "Machine part",
  other: "Other stock",
};
const qty = (n: number, unit: AdjustItem["unit"]) =>
  `${Number(n.toFixed(1)).toLocaleString("en-US")} ${unit === "grams" ? "g" : "pcs"}`;
const signed = (n: number, unit: AdjustItem["unit"]) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${qty(Math.abs(n), unit)}`;
const num = (v: string | undefined) => (v == null || v.trim() === "" ? null : Number(v.replace(/,/g, "")));

/** R6 Adjust stock: pick the item, say how (weigh, new count, add or remove), and why. */
export function AdjustForm({
  items,
  reasons,
  initialId = null,
}: {
  items: AdjustItem[];
  reasons: readonly string[];
  initialId?: string | null;
}) {
  const [id, setId] = useState<string | null>(initialId);
  const item = items.find((i) => String(i.id) === id);
  const canWeigh = item?.type === "filament";
  const [mode, setMode] = useState(item?.type === "filament" ? "weigh" : "count");
  const how = canWeigh ? mode : mode === "weigh" ? "count" : mode;
  const u = item?.unit === "grams" ? "g" : undefined;
  const [v, setV] = useState<Record<string, string>>({});
  const empty = v.emptySpoolG ?? String(item?.emptySpoolWeightG ?? "");

  // Live result (prototype "Change" panel): what the app has, what it will have, and what it's worth.
  let after: number | null = null;
  if (item) {
    if (how === "weigh") {
      const scale = num(v.scaleG);
      const e = num(empty);
      const n = num(v.spools ?? "1") ?? 1;
      after = scale != null && e != null ? Math.max(0, scale - n * e) : null;
    } else if (how === "count") after = num(v.count);
    else {
      const d = num(v.delta);
      after = d == null ? null : item.onHand + d;
    }
    if (after != null && !Number.isFinite(after)) after = null;
  }
  const diff = item && after != null ? after - item.onHand : null;
  const needsPrice = item != null && item.avgCostUsd == null && (diff == null || diff > 0);
  const typedPrice = num(v.price);
  const each =
    item?.avgCostUsd ?? (typedPrice == null ? null : item?.unit === "grams" ? typedPrice / 1000 : typedPrice);
  const value = diff != null && each != null ? diff * each : null;

  const aside = (
    <div className="hidden lg:block">
      <Panel title="Change" titleId="adjust-change">
        {item ? (
          <>
            <KeyValues
              items={[
                ["Before", qty(item.onHand, item.unit)],
                ["After", after == null ? "—" : qty(after, item.unit)],
                [
                  <span key="d" className="font-semibold text-ink">
                    Difference
                  </span>,
                  <span key="v" className="font-semibold">
                    {diff == null ? "—" : signed(diff, item.unit)}
                  </span>,
                ],
                [
                  "Value",
                  value == null
                    ? "—"
                    : `${value < 0 ? "−" : value > 0 ? "+" : ""}${formatMoney(Math.abs(value), "USD")}`,
                ],
              ]}
            />
            <p className="pt-2 text-xs text-ink-muted">
              Removed stock is written off at its average cost. Past print costs don&apos;t change. Only the owner
              account can save this.
            </p>
          </>
        ) : (
          <p className="text-sm text-ink-muted">Pick an item to see the change.</p>
        )}
      </Panel>
    </div>
  );

  return (
    <ActionForm
      action={adjustStockAction}
      submitLabel="Save adjustment"
      cancelHref="/stock"
      aside={aside}
      onFieldInput={(name, val) => setV((s) => ({ ...s, [name]: val }))}
      defaults={{
        reason: how === "weigh" ? "Weighed" : "Counted",
        emptySpoolG: String(item?.emptySpoolWeightG ?? ""),
        spools: "1",
      }}
    >
      <Card className="flex flex-col gap-4">
        <PickerWithError
          name="stockItemId"
          label="Item"
          placeholder="Search filament, packaging, parts, products"
          value={id}
          onChange={(next) => {
            setId(next);
            setV({});
            const it = items.find((i) => String(i.id) === next);
            setMode(it?.type === "filament" ? "weigh" : "count");
          }}
          items={items.map((i) => ({
            id: String(i.id),
            label: i.name,
            sub: `${TYPE[i.type]} · app thinks ${qty(i.onHand, i.unit)}`,
          }))}
        />
        {item ? (
          <>
            <input type="hidden" name="mode" value={how} />
            <Segmented
              key={`${item.id}`}
              name="how"
              legend="How"
              defaultValue={how}
              onChange={setMode}
              options={[
                ...(canWeigh ? [{ value: "weigh", label: "Weigh the spool" }] : []),
                { value: "count", label: "New count" },
                { value: "delta", label: "Add or remove" },
              ]}
            />
            {how === "weigh" ? (
              <div key={`w${item.id}`} className="grid gap-3 sm:grid-cols-3">
                <NumberField name="scaleG" label="On the scale" suffix="g" hint="All open spools of it, together." />
                <NumberField name="spools" label="Spools weighed" hint="Each one's empty weight comes off." />
                <NumberField name="emptySpoolG" label="Empty spool" suffix="g" hint="One spool. Remembered." />
              </div>
            ) : how === "count" ? (
              <NumberField name="count" label="You have now" suffix={u} />
            ) : (
              <NumberField name="delta" label="Change by" suffix={u} hint="Minus to remove, plus to add." />
            )}
            {needsPrice ? (
              <NumberField
                name="price"
                label="Price paid"
                prefix="$"
                suffix={item.unit === "grams" ? "per kg" : "each"}
                hint="This item has no price yet. Needed when you add to it, so what uses it has a cost."
              />
            ) : null}
            {/* Keyed on How so the reason follows it (Weighed for a weigh-in, Counted otherwise). */}
            <div key={how}>
              <SelectField name="reason" label="Reason" options={reasons.map((r) => ({ value: r, label: r }))} />
            </div>
            <TextField name="note" label="Note" placeholder="Monthly check" hint="Optional." />
          </>
        ) : null}
      </Card>
    </ActionForm>
  );
}

/** The picker shows the form's error ("Choose a stock item") from the ActionForm context. */
function PickerWithError(props: Omit<Parameters<typeof SearchPicker>[0], "error">) {
  const { error } = useFieldState(props.name);
  return <SearchPicker {...props} error={props.value ? undefined : error} />;
}
