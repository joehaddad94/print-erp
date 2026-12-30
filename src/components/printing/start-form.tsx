"use client";

import { Link } from "@/components/ui/link";
import { useId, useState, type ReactNode } from "react";
import { ActionForm, useFieldState } from "@/components/form/action-form";
import { DateTimeField, NumberField } from "@/components/form/fields";
import { ColourField } from "@/components/form/colour-field";
import { filamentColourName } from "@/lib/colour";
import { uploadGcode } from "@/components/recipes/gcode-client";
import { ImportDetails, KindNote, KINDS } from "@/components/recipes/import-details";
import {
  num,
  useGcodeImport,
  type Kind,
  type ProductOption,
  type RecipeGroup,
} from "@/components/recipes/use-gcode-import";
import { Button, Callout, Card, CostLine, CostTotal, FileDrop, Panel, Segmented } from "@/components/ui";
import { Icon } from "@/components/shell/icons";
import { PrinterChoice } from "./printer-choice";
import { FilamentParts, linesOf, rowsOf, type PartRow } from "./filament-parts";
import { recipeSplit } from "@/lib/filament-split";
import { SearchPicker } from "@/components/ui/search-picker";
import { jobCost, unitCost, type MissingInput } from "@/lib/cost";
import { formatDuration } from "@/lib/format";
import { printerModelsMatch, SUPPORTED_SLICERS, type ParsedGcode } from "@/lib/gcode";
import { formatMoney } from "@/lib/money";
import { startPrintAction } from "@/server/printing/actions";
import type { FormState } from "@/server/form";
import type { PrintAgain, startOptions } from "@/server/printing/service";
import type { BlobUploadFlavor, StorageMode } from "@/server/storage";

type Options = Awaited<ReturnType<typeof startOptions>>;
type RecipeView = Pick<
  Options["recipes"][number],
  "plateGrams" | "estimatedSeconds" | "material" | "printerModel" | "nozzleMm" | "allowancePct" | "split"
> & { items: { name: string; qty: number }[] };

/** What Start needs to read a file and upload it (same as Import). */
export type FileOptions = {
  /** False on Vercel without a Blob store: the file can't be kept, so only saved recipes work. */
  available: boolean;
  mode: StorageMode;
  access: "private" | "public";
  flavor: BlobUploadFlavor;
  products: ProductOption[];
  tolerance: { grams: number; pct: number };
};
const usd = (n: number) => formatMoney(n, "USD");
/** Stamp for a refused Start (only ever called from the submit handler, never while rendering). */
const now = () => Date.now();

/** D16: warn when the file was sliced for another printer or nozzle. */
function mismatch(r: RecipeView, p: Options["printers"][number]): string[] {
  const out: string[] = [];
  if (r.printerModel && p.model && !printerModelsMatch(r.printerModel, p.model))
    out.push(`The file was sliced for ${r.printerModel}, not ${p.model}.`);
  if (r.nozzleMm != null && p.nozzleMm != null && Math.abs(r.nozzleMm - p.nozzleMm) > 1e-6)
    out.push(`The file uses a ${r.nozzleMm} mm nozzle; ${p.name} has ${p.nozzleMm} mm.`);
  return out;
}

/** Saved recipes as groups a new file can version, with their items' object names (Nov 26). */
function groupsOf(recipes: Options["recipes"]): RecipeGroup[] {
  return recipes.map((r) => ({
    recipeGroup: r.recipeGroup,
    name: r.name,
    items: r.items.map((i) => ({ objectName: i.objectName, productId: i.productId })),
  }));
}

/** Joe, Nov 26: a re-slice keeps the STL names, so a recipe holding every object of the file is suggested. */
function suggestGroup(groups: RecipeGroup[], parsed: ParsedGcode): RecipeGroup | undefined {
  const names = parsed.objects.map((o) => o.rawName).filter(Boolean);
  if (names.length === 0) return undefined;
  return groups.find((g) => names.every((n) => g.items.some((i) => i.objectName === n)));
}

/** Joe, Nov 26: for a new file, pick a filament only when exactly one in stock has its material. */
function onlyMatch(filaments: Options["filaments"], material: string | null | undefined): string {
  if (!material) return "";
  const m = filaments.filter((f) => f.onHand > 0 && f.material?.toLowerCase() === material.toLowerCase());
  return m.length === 1 ? String(m[0]!.id) : "";
}

export function StartForm({
  options,
  file: fileOpts,
  initialRecipeId,
  again,
}: {
  options: Options;
  file: FileOptions;
  /** "Print more" on a product or recipe page opens Start with that recipe picked. */
  initialRecipeId?: string;
  /** "Print again" on a past print (Dec 15): printer and filaments filled in from that job. */
  again?: PrintAgain;
}) {
  const free = options.printers.filter((p) => !p.busy);
  const againPrinter = again ? free.find((p) => p.id === again.machineId) : undefined;
  const againFilament =
    again?.filamentId != null ? options.filaments.find((f) => f.id === again.filamentId) : undefined;
  const fileId = useId();
  const groups = groupsOf(options.recipes);
  const picked =
    initialRecipeId && options.recipes.some((r) => String(r.id) === initialRecipeId) ? initialRecipeId : "";
  const [source, setSource] = useState<"recipe" | "file">(picked || !fileOpts.available ? "recipe" : "file");
  const [recipeId, setRecipeId] = useState(picked);
  const [printerId, setPrinterId] = useState(
    againPrinter ? String(againPrinter.id) : free.length === 1 ? String(free[0]!.id) : "",
  );
  /** undefined = picked for you from the recipe's material; "" = cleared by you. */
  const [filamentId, setFilamentId] = useState<string | undefined>(
    againFilament && againFilament.onHand > 0 ? String(againFilament.id) : undefined,
  );
  /** Filament per part as edited here, for the recipe or file it was edited for (Dec 4). */
  const [edited, setEdited] = useState<{ key: string; rows: PartRow[] } | null>(
    again?.parts && picked ? { key: `recipe:${picked}`, rows: rowsOf(again.parts) } : null,
  );
  /** Product or part per item of a saved recipe, as changed here (Dec 15), by product id. */
  const [kinds, setKinds] = useState<Record<number, Kind>>({});
  const imp = useGcodeImport({
    tolerance: fileOpts.tolerance,
    onParsed: (p) => suggestGroup(groups, p),
    upload: (f) => uploadGcode(f, fileOpts.mode, fileOpts.access, fileOpts.flavor),
  });

  // Joe, Nov 26: the identical file already saved → Start uses that recipe.
  const dupRecipe = imp.duplicate ? options.recipes.find((r) => r.id === imp.duplicate!.id) : undefined;
  const fromFile = source === "file" && !!imp.parsed && !imp.duplicate;
  const savedRecipe =
    source === "recipe"
      ? options.recipes.find((r) => String(r.id) === recipeId)
      : source === "file"
        ? dupRecipe
        : undefined;
  const fileMinutes = imp.timeEstimated ? num(imp.minutes) : null;
  const recipe: RecipeView | undefined = fromFile
    ? {
        plateGrams: imp.plateGrams > 0 ? imp.plateGrams : 0,
        estimatedSeconds: fileMinutes != null ? fileMinutes * 60 : imp.parsed!.estimatedSeconds,
        material: imp.parsed!.material,
        printerModel: imp.parsed!.printerModel,
        nozzleMm: imp.parsed!.nozzleMm,
        allowancePct: null,
        split: recipeSplit({
          colourChanges: imp.parsed!.colourChanges,
          filamentSplit: null,
          plateGrams: imp.plateGrams > 0 ? imp.plateGrams : null,
        }),
        items: imp.rows.map((r) => ({
          name:
            (r.productId ? fileOpts.products.find((p) => String(p.id) === r.productId)?.label : r.newName) || r.label,
          qty: num(r.qty) || 0,
        })),
      }
    : savedRecipe;
  const printer = free.find((p) => String(p.id) === printerId);
  const autoFilament =
    filamentId ??
    (fromFile
      ? onlyMatch(options.filaments, recipe?.material)
      : String(
          options.filaments.find(
            (f) => f.onHand > 0 && recipe?.material && f.material?.toLowerCase() === recipe.material.toLowerCase(),
          )?.id ??
            options.filaments.find((f) => f.onHand > 0)?.id ??
            "",
        ));
  const filament = options.filaments.find((f) => String(f.id) === autoFilament);

  /** Filament of the recipe's material comes first in the picker. */
  const matching = recipe?.material
    ? options.filaments
        .filter((f) => f.onHand > 0 && f.material?.toLowerCase() === recipe.material!.toLowerCase())
        .map((f) => String(f.id))
    : [];

  // Filament per part: the recipe's (or file's) split, unless edited here for this print.
  const partsKey = source === "file" ? `file:${imp.file?.name ?? ""}:${imp.file?.size ?? 0}` : `recipe:${recipeId}`;
  const ownRows = edited?.key === partsKey ? edited.rows : null;
  const rows: PartRow[] = ownRows ?? (recipe && recipe.split.length > 1 ? rowsOf(recipe.split) : []);
  const showParts = rows.length > 0;
  /** Grams or parts changed here: they apply to this print only (picking filaments is kept). */
  const gramsChanged =
    !!ownRows &&
    (!recipe ||
      ownRows.length !== recipe.split.length ||
      ownRows.some((r, i) => Math.abs(Number(r.grams) - recipe.split[i]!.grams) > 0.01));
  const setRows = (r: PartRow[]) => setEdited({ key: partsKey, rows: r });
  const partLines = linesOf(rows);
  const partsGrams = partLines.reduce((s, l) => s + (l.grams > 0 ? l.grams : 0), 0);
  const fileSplit = showParts ? partLines.map((l) => ({ ...l, grams: l.grams > 0 ? l.grams : 0.01 })) : null;
  const costOf = (id: number | null) => options.filaments.find((f) => f.id === id)?.costPerGramUsd ?? null;
  // Dec 28: the pieces' colour follows the filament(s) until you type another.
  const colourOf = (id: number | null) => options.filaments.find((f) => f.id === id)?.color ?? null;
  const autoColour =
    filamentColourName(showParts ? partLines.map((l) => colourOf(l.filamentId)) : [filament?.color ?? null]) ?? "";
  const [typedColour, setTypedColour] = useState<string | undefined>(undefined);
  const colour = typedColour ?? autoColour;

  const estimate =
    recipe && printer && (showParts ? partsGrams > 0 : filament) && recipe.estimatedSeconds && recipe.plateGrams > 0
      ? jobCost({
          filaments: showParts
            ? partLines.map((l) => ({ grams: l.grams > 0 ? l.grams : 0, costPerGramUsd: costOf(l.filamentId) }))
            : [{ grams: recipe.plateGrams, costPerGramUsd: filament!.costPerGramUsd }],
          hours: recipe.estimatedSeconds / 3600,
          powerKw: printer.powerKw,
          kwhPriceUsd: options.kwhPriceUsd,
          machineCostPerHourUsd: printer.costPerHourUsd,
        })
      : null;
  const allowance = recipe?.allowancePct ?? options.allowancePct;

  /** File mode: upload the new file first, then Start saves it as a recipe and starts in one go. */
  async function start(prev: FormState, fd: FormData): Promise<FormState> {
    if (source === "file") {
      const values = Object.fromEntries([...fd.entries()].filter(([, v]) => typeof v === "string")) as Record<
        string,
        string
      >;
      if (!imp.parsed) return { error: "Choose a .gcode file.", values, version: now() };
      if (!imp.duplicate) {
        if (!imp.ready)
          return { error: "Finish the recipe details and the items on the plate first.", values, version: now() };
        try {
          // Usually already uploaded while the form was filled in (a refused Start reuses it too).
          const url = await imp.fileUrl();
          // The filaments chosen per part are kept on the new recipe for next time.
          fd.set("recipeImport", JSON.stringify({ ...imp.payload(url), filamentSplit: fileSplit }));
        } catch {
          return {
            error: "The upload failed. Nothing was saved. Check your connection and try again.",
            values,
            version: now(),
          };
        }
      } else if (!dupRecipe)
        return {
          error: `This file is ${imp.duplicate.name} v${imp.duplicate.version}, an older version. Choose the current version under Saved recipe.`,
          values,
          version: now(),
        };
    }
    return startPrintAction(prev, fd);
  }

  const perPiece =
    estimate?.complete && recipe && recipe.items.length === 1
      ? unitCost({
          share: estimate.total,
          planned: recipe.items[0]!.qty,
          good: recipe.items[0]!.qty,
          method: options.method,
          allowancePct: allowance,
        })
      : null;
  const hours = (recipe?.estimatedSeconds ?? 0) / 3600;
  const pieces = recipe ? recipe.items.reduce((n, x) => n + x.qty, 0) : 0;

  const costPanel = (
    <Panel title="Cost of this print" titleId="start-cost">
      <div aria-live="polite">
        {!recipe ? (
          <p className="text-sm text-ink-muted">Choose what to print.</p>
        ) : estimate?.complete ? (
          <dl className="flex flex-col">
            {showParts ? (
              <CostLine
                label={`Filament · ${Number(partsGrams.toFixed(1))} g in ${rows.length} part${rows.length === 1 ? "" : "s"}`}
                value={usd(estimate.filament)}
              />
            ) : (
              <CostLine
                label={`Filament · ${Number(recipe.plateGrams.toFixed(1))} g × ${usd(filament!.costPerGramUsd!)}`}
                value={usd(estimate.filament)}
              />
            )}
            <CostLine
              label={`Electricity · ${Number(hours.toFixed(2))} h × ${printer!.powerKw} kW × ${usd(options.kwhPriceUsd!)}`}
              value={usd(estimate.electricity)}
            />
            <CostLine label={`Machine wear · ${Number(hours.toFixed(2))} h`} value={usd(estimate.wear)} />
            <CostTotal label="Job cost" value={usd(estimate.total)} />
            {perPiece != null ? (
              <CostLine
                strong
                label={
                  <>
                    Per piece ({pieces} on the plate)
                    {options.method === "allowance" ? (
                      <span className="block text-xs font-normal text-ink-muted">
                        incl. {allowance}% failure allowance
                      </span>
                    ) : null}
                  </>
                }
                value={usd(perPiece)}
              />
            ) : (
              <CostLine label="On the plate" value={recipe.items.map((x) => `${x.qty} × ${x.name}`).join(", ")} />
            )}
          </dl>
        ) : estimate ? (
          <MissingList missing={estimate.missing} printerId={printer?.id} />
        ) : (
          <p className="text-sm text-ink-muted">Choose a printer and filament to see the cost.</p>
        )}
      </div>
    </Panel>
  );

  return (
    <div className="flex flex-col gap-4">
      {options.printers
        .filter((p) => p.busy)
        .map((p) => (
          <Callout key={p.id} tone="warning" title={`Busy: ${p.busy!.recipeName}`}>
            {p.name}, started{" "}
            {new Date(p.busy!.startedAt).toLocaleTimeString("en-GB", {
              hour: "2-digit",
              minute: "2-digit",
              timeZone: "Asia/Beirut",
            })}
            .{" "}
            <Link
              className="inline-flex min-h-control items-center font-semibold underline"
              href={`/print/${p.busy!.jobId}`}
            >
              Finish this print
            </Link>
          </Callout>
        ))}
      {free.length === 0 ? null : (
        <ActionForm
          action={start}
          submitLabel={fromFile ? "Save recipe and start print" : "Start print"}
          cancelHref="/"
          defaults={{
            machineId: printerId,
            filamentId: autoFilament,
            plates: String(again?.platesLeft || 1),
          }}
          aside={costPanel}
        >
          {again ? (
            <AgainNote again={again} picked={!!picked} printerFree={!!againPrinter} filament={againFilament} />
          ) : null}
          <Card className="flex flex-col gap-4">
            <Segmented
              name={`${fileId}-source`}
              legend="Print from"
              defaultValue={source}
              options={[
                { value: "file", label: "G-code file" },
                { value: "recipe", label: "Saved recipe" },
              ]}
              onChange={(v) => setSource(v as "file" | "recipe")}
            />

            {source === "recipe" ? (
              <>
                <WithError name="recipeId">
                  {(recipeError) => (
                    <SearchPicker
                      name="recipeId"
                      defaultId={picked || undefined}
                      label="Recipe"
                      placeholder="Search recipes"
                      hint="Search by recipe, product or material. Recently printed show first."
                      recentLabel="Recently printed"
                      items={options.recipes.map((r) => ({
                        id: String(r.id),
                        label: `${r.name} · v${r.version}`,
                        sub: `${r.items.map((i) => `${i.qty} × ${i.name}`).join(", ")} · ${r.material ?? ""} · ${Number(
                          r.plateGrams.toFixed(1),
                        )} g · ${formatDuration(r.estimatedSeconds)}`,
                        keywords: r.material ?? undefined,
                      }))}
                      recentIds={options.recentRecipeIds.map(String)}
                      empty="No recipe matches. Use the G-code file tab to add it."
                      error={recipeError}
                      onChange={(id) => {
                        setRecipeId(id ?? "");
                        setFilamentId(undefined);
                      }}
                    />
                  )}
                </WithError>
                {savedRecipe ? (
                  <PlateKinds idPrefix={fileId} items={savedRecipe.items} kinds={kinds} onChange={setKinds} />
                ) : null}
              </>
            ) : !fileOpts.available ? (
              <Callout tone="warning" title="File storage isn't connected">
                Connect a Vercel Blob store to start from a file. Saved recipes still work.
              </Callout>
            ) : (
              <>
                <FileDrop
                  id={`${fileId}-gcode`}
                  label="G-code file"
                  accept=".gcode"
                  file={imp.file ?? null}
                  status={
                    imp.reading
                      ? "reading…"
                      : imp.parsed
                        ? `${imp.parsed.slicerName ?? "Unknown slicer"} · read OK`
                        : undefined
                  }
                  hint={`Saved as a recipe when the print starts. Plain .gcode from ${SUPPORTED_SLICERS}.`}
                  onFile={(f) => {
                    setFilamentId(undefined);
                    void imp.choose(f);
                  }}
                />
                {imp.error ? <Callout tone="danger">{imp.error}</Callout> : null}
                {imp.duplicate && dupRecipe ? (
                  <>
                    <input type="hidden" name="recipeId" value={dupRecipe.id} />
                    <Callout tone="success" title="Already saved.">
                      This file is{" "}
                      <Link
                        className="inline-flex min-h-control items-center font-semibold underline"
                        href={`/recipes/${dupRecipe.id}`}
                      >
                        {dupRecipe.name} v{dupRecipe.version}
                      </Link>
                      . Start uses it, and no copy is saved.
                    </Callout>
                    <PlateKinds idPrefix={fileId} items={dupRecipe.items} kinds={kinds} onChange={setKinds} />
                  </>
                ) : imp.duplicate ? (
                  <Callout tone="danger" title="Older version">
                    This file is {imp.duplicate.name} v{imp.duplicate.version}, which is no longer the current version.
                    Choose the current one under Saved recipe.
                  </Callout>
                ) : null}
                {fromFile ? (
                  <ImportDetails
                    imp={imp}
                    idPrefix={fileId}
                    products={fileOpts.products}
                    versionChoices={groups}
                    nested
                  />
                ) : null}
              </>
            )}
          </Card>

          <Card className="flex flex-col gap-1.5">
            {again ? <input type="hidden" name="againOf" value={again.jobId} /> : null}
            <div className="max-w-40">
              <NumberField name="plates" label="Plates" suffix="×" />
            </div>
            <p className="text-xs text-ink-muted">
              How many times to print this plate. A printer runs one at a time: Finish starts the next one, or logs them
              all at once if they&rsquo;re already printed.
            </p>
            <div className="mt-3 max-w-72">
              <DateTimeField
                name="printedOn"
                label="Printed on"
                optional
                hint="Leave empty if it starts now. Logging a print that already ran? Enter when it started."
              />
            </div>
          </Card>

          <Card className="flex flex-col gap-4">
            <h2 className="text-xs font-semibold tracking-wider text-ink-muted uppercase">Machine and filament</h2>
            <div className="flex flex-col gap-1.5">
              <PrinterChoice
                name="machineId"
                printers={options.printers.map((p) => ({ ...p, busy: !!p.busy }))}
                value={printerId}
                onChange={setPrinterId}
              />
              <p className="text-xs text-ink-muted">
                {free.length === 1 && options.printers.length === 1
                  ? "Your only active printer, so it is picked for you. A busy printer cannot be picked."
                  : "A busy printer cannot be picked."}
              </p>
              <WithError name="machineId">
                {(e) => (e ? <p className="text-sm font-medium text-danger">{e}</p> : null)}
              </WithError>
            </div>

            {showParts ? (
              <WithError name="parts">
                {(partsError) => (
                  <>
                    <input
                      type="hidden"
                      name="parts"
                      value={JSON.stringify(partLines.map((l) => ({ filamentId: l.filamentId, grams: l.grams })))}
                    />
                    <FilamentParts
                      rows={rows}
                      onChange={setRows}
                      filaments={options.filaments}
                      error={partsError}
                      note={
                        gramsChanged
                          ? "Grams changed for this print only. Change the recipe to keep it for next time."
                          : recipe && recipe.split.length > 1
                            ? `The file changes colour ${recipe.split.length - 1} time${recipe.split.length === 2 ? "" : "s"}. Grams per part are from the file.`
                            : undefined
                      }
                    />
                  </>
                )}
              </WithError>
            ) : (
              <>
                <WithError name="filamentId">
                  {(filamentError) => (
                    <SearchPicker
                      name="filamentId"
                      label="Filament"
                      placeholder="Search material or colour"
                      value={autoFilament}
                      onChange={(id) => setFilamentId(id ?? "")}
                      recentIds={matching}
                      recentLabel={recipe?.material ? `Matches the file · ${recipe.material}` : undefined}
                      error={autoFilament ? undefined : filamentError}
                      hint={
                        fromFile && !autoFilament && recipe?.material
                          ? `More than one filament (or none) in stock is ${recipe.material}. Choose the one on the printer.`
                          : "Filament that matches the file is listed first."
                      }
                      items={options.filaments.map((f) => ({
                        id: String(f.id),
                        label: f.name,
                        sub: [
                          f.onHand > 0 ? `${Math.round(f.onHand).toLocaleString("en-US")} g left` : "Out of stock",
                          f.costPerGramUsd != null ? `${usd(f.costPerGramUsd * 1000)}/kg` : null,
                        ]
                          .filter(Boolean)
                          .join(" · "),
                        keywords: f.material ?? undefined,
                        badge: f.onHand > 0 && f.low ? "Low" : undefined,
                        disabled: f.onHand <= 0,
                      }))}
                      empty="No filament matches. Buy it under Add purchase."
                    />
                  )}
                </WithError>
                {recipe ? (
                  <p className="-mt-2 text-sm text-ink-muted">
                    {Number(recipe.plateGrams.toFixed(1))} g from the file. Weigh or correct it at Finish.
                  </p>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  className="-mt-2 -ml-2 self-start"
                  onClick={() =>
                    setRows([
                      {
                        grams: recipe ? String(Number(recipe.plateGrams.toFixed(2))) : "",
                        filamentId: autoFilament,
                        fromZ: null,
                      },
                      { grams: "", filamentId: "", fromZ: null },
                    ])
                  }
                >
                  <Icon name="plus" size={15} />
                  Add a colour
                </Button>
              </>
            )}

            <ColourField
              name="colour"
              label="Colour of the pieces"
              value={colour}
              onChange={setTypedColour}
              placeholder="No colour"
              suggestions={[autoColour, ...options.filaments.map((f) => f.color ?? "")]}
              hint={
                typedColour === undefined
                  ? "From the filament. Finished pieces go to stock in this colour."
                  : "Finished pieces go to stock in this colour. Empty = no colour."
              }
            />

            {recipe && printer
              ? mismatch(recipe, printer).map((m) => (
                  <Callout key={m} tone="warning">
                    {m}
                  </Callout>
                ))
              : null}
          </Card>
        </ActionForm>
      )}
    </div>
  );
}

/** What "Print again" carried over, and anything it could not (Dec 15). */
function AgainNote({
  again,
  picked,
  printerFree,
  filament,
}: {
  again: PrintAgain;
  picked: boolean;
  printerFree: boolean;
  filament?: { name: string; onHand: number };
}) {
  if (!picked)
    return (
      <Callout tone="danger" title={`Print #${again.jobId} can't be printed again as it was`}>
        {again.recipeId == null
          ? `${again.recipeName} was deleted. Restore it in Change history, or choose another recipe below.`
          : `A product on ${again.recipeName} was deleted. Restore it in Change history, or choose another recipe below.`}
      </Callout>
    );
  const notes: ReactNode[] = [];
  if (again.version !== again.oldVersion)
    notes.push(
      <>
        Print #{again.jobId} used v{again.oldVersion}. This uses{" "}
        <Link
          className="inline-flex min-h-control items-center font-semibold underline"
          href={`/recipes/${again.recipeId}`}
        >
          the current version, v{again.version}
        </Link>
        , so grams and time come from it.
      </>,
    );
  if (!printerFree) notes.push("Its printer is busy or no longer active. Choose another printer.");
  if (filament && filament.onHand <= 0) notes.push(`${filament.name} is out of stock. Choose another filament.`);
  return (
    <Callout tone={notes.length ? "warning" : "info"} title={`Filled in from print #${again.jobId}`}>
      {notes.length ? (
        <ul className="flex flex-col gap-1">
          {notes.map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>
      ) : (
        "Same recipe, printer and filament. Change anything before you start."
      )}
    </Callout>
  );
}

/** The form's error for one field (ActionForm context), passed to a render function. */
function WithError({ name, children }: { name: string; children: (error?: string) => ReactNode }) {
  return <>{children(useFieldState(name).error)}</>;
}

function MissingList({ missing, printerId }: { missing: MissingInput[]; printerId?: number }) {
  const map: Record<MissingInput, [string, string]> = {
    electricity_price: ["Set the electricity price", "/settings"],
    machine_power: ["Set the printer's power", `/machines/${printerId ?? ""}`],
    machine_cost: ["Set the printer's purchase cost", `/machines/${printerId ?? ""}`],
    filament_cost: ["Add a purchase of this filament", "/purchases/new"],
  };
  return (
    <div>
      <p className="font-semibold">Cost incomplete. You can still start; add these before Finish:</p>
      <ul className="list-disc pl-5">
        {missing.map((m) => (
          <li key={m}>
            <Link className="inline-flex min-h-control items-center font-semibold underline" href={map[m][1]}>
              {map[m][0]}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Product or part for each item of a saved recipe (Dec 15). The type belongs to the item, so it is
 * pre-filled from it; changing it here changes the item everywhere when the print starts.
 */
function PlateKinds({
  idPrefix,
  items,
  kinds,
  onChange,
}: {
  idPrefix: string;
  items: { productId: number; name: string; qty: number; kind: Kind }[];
  kinds: Record<number, Kind>;
  onChange: (k: Record<number, Kind>) => void;
}) {
  const seen = new Set<number>();
  const unique = items.filter((i) => !seen.has(i.productId) && seen.add(i.productId));
  return (
    <div className="flex flex-col gap-3 border-t border-border pt-4">
      <h3 className="text-sm font-semibold text-ink">What&apos;s on the plate</h3>
      {unique.map((i) => {
        const kind = kinds[i.productId] ?? i.kind;
        return (
          <div key={i.productId} className="grid items-start gap-x-4 gap-y-1.5 sm:grid-cols-2">
            <p className="min-w-0 pt-1 text-md break-words text-ink sm:pt-7">
              <span className="tabular-nums">{i.qty} ×</span> {i.name}
            </p>
            <div className="flex flex-col gap-1.5">
              <Segmented
                name={`kind-${i.productId}`}
                legend="Type"
                options={KINDS}
                value={kind}
                onChange={(v) => onChange({ ...kinds, [i.productId]: v as Kind })}
              />
              <KindNote id={`${idPrefix}-kind-${i.productId}`} kind={kind} changed={kind !== i.kind} name={i.name} />
            </div>
          </div>
        );
      })}
    </div>
  );
}
