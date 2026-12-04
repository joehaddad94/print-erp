"use client";

import { useState, type ReactNode } from "react";
import { ActionForm, useFieldState } from "@/components/form/action-form";
import {
  FilamentParts,
  linesOf,
  rowsOf,
  type FilamentChoice,
  type PartRow,
} from "@/components/printing/filament-parts";
import type { FilamentSplitLine } from "@/lib/filament-split";
import { saveFilamentSplitAction } from "@/server/recipes/actions";

/**
 * Filament per colour on the recipe (Joe, Dec 4): the file's colour changes, with the filament and
 * grams of each part. Saved for every future print; Start print can still change it for one print.
 */
export function FilamentSplitForm({
  recipeId,
  split,
  filaments,
  note,
}: {
  recipeId: number;
  split: FilamentSplitLine[];
  filaments: FilamentChoice[];
  note?: string;
}) {
  const [rows, setRows] = useState<PartRow[]>(() => rowsOf(split));
  return (
    <ActionForm
      action={saveFilamentSplitAction.bind(null, recipeId)}
      submitLabel="Save filaments"
      submitVariant="secondary"
    >
      <input type="hidden" name="split" value={JSON.stringify(linesOf(rows))} />
      <WithError name="split">
        {(error) => (
          <FilamentParts
            rows={rows}
            onChange={setRows}
            filaments={filaments}
            error={error}
            legend="Filament per colour"
            legendHidden
            note={note}
          />
        )}
      </WithError>
      <p className="text-xs text-ink-muted">
        Applies to prints started after you save. The parts&apos; grams become the plate&apos;s grams.
      </p>
    </ActionForm>
  );
}

function WithError({ name, children }: { name: string; children: (error?: string) => ReactNode }) {
  return <>{children(useFieldState(name).error)}</>;
}
