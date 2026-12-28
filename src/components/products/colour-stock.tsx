"use client";

import { ActionForm } from "@/components/form/action-form";
import { ColourDot, ColourField } from "@/components/form/colour-field";
import { NumberField, SelectField } from "@/components/form/fields";
import type { FormState } from "@/server/form";

type Bucket = { colour: string | null; onHand: number };

/**
 * Product page › Stock by colour (Dec 28, owner): move pieces from one colour to another. This
 * is how stock from before colours ("No colour") gets its colours, and how a wrong one is fixed.
 */
export function MoveColourForm({
  action,
  buckets,
  suggestions,
}: {
  action: (prev: FormState, fd: FormData) => Promise<FormState>;
  buckets: Bucket[];
  suggestions: string[];
}) {
  const from = buckets.filter((b) => b.onHand > 0);
  if (!from.length) return null;
  const first = from.find((b) => b.colour == null) ?? from[0]!;
  return (
    <ActionForm
      action={action}
      submitLabel="Change colour"
      submitVariant="secondary"
      bar={false}
      defaults={{ from: first.colour ?? "", qty: String(first.onHand) }}
    >
      <h3 className="text-sm font-semibold text-ink">Change the colour of pieces in stock</h3>
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectField
          name="from"
          label="From"
          options={from.map((b) => ({
            value: b.colour ?? "",
            label: `${b.colour ?? "No colour"} · ${b.onHand} in stock`,
          }))}
        />
        <NumberField name="qty" label="How many" />
      </div>
      <ColourField
        name="to"
        label="To colour"
        placeholder="No colour"
        suggestions={suggestions}
        hint="They keep their cost. Orders for that colour reserve them."
      />
    </ActionForm>
  );
}

export function ColourName({ colour }: { colour: string | null }) {
  return (
    <span className="flex items-center gap-2">
      <ColourDot colour={colour} />
      {colour ?? <span className="text-ink-muted">No colour</span>}
    </span>
  );
}
