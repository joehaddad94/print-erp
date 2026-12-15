"use client";

import { Badge, Button, Callout, Card, Field, Input, Segmented } from "@/components/ui";
import { AffixInput } from "@/components/ui/field";
import { useFormFieldErrors } from "@/components/form/action-form";
import { cn } from "@/lib/cn";
import { NAME_MAX } from "@/server/form";
import { formatDuration } from "@/lib/format";
import { gramsCheckMessage, num } from "./grams-split";
import { round, type GcodeImport, type Kind, type ProductOption, type RecipeGroup } from "./use-gcode-import";

/**
 * What a new .gcode becomes (D14, D17), as in the prototype's Import G-code: what the file says,
 * what's on the plate (with the grams check), and what to save it as. Used by Import and by
 * Start print's "G-code file" (nested: sections divided by a rule instead of cards).
 */
export function ImportDetails({
  imp,
  idPrefix,
  products,
  versionChoices,
  nested = false,
}: {
  imp: GcodeImport;
  idPrefix: string;
  products: ProductOption[];
  /** Recipes this file can become a new version of. */
  versionChoices?: RecipeGroup[];
  /** Inside another card (Start print): sections are divided by a rule instead of nested cards. */
  nested?: boolean;
}) {
  const { parsed, rows, update, gramsEstimated, timeEstimated, check, plateGrams } = imp;
  // Import keeps the server's messages itself; Start print gets them as "recipe.<path>" form errors.
  const formErrors = useFormFieldErrors();
  const err = (path: string) => imp.fieldErrors[path] ?? formErrors[`recipe.${path}`];
  if (!parsed) return null;
  const pieces = rows.reduce((n, r) => n + (num(r.qty) > 0 ? num(r.qty) : 0), 0);
  const canVersion = !imp.fixedGroup && !!versionChoices?.length;
  return (
    <>
      <Section nested={nested} title="From the file">
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
          <Spec label="Slicer">{[parsed.slicerName, parsed.slicerVersion].filter(Boolean).join(" ") || "Unknown"}</Spec>
          <Spec label="Printer">{parsed.printerModel ?? "—"}</Spec>
          <Spec label="Nozzle">{parsed.nozzleMm != null ? `${parsed.nozzleMm} mm` : "—"}</Spec>
          <Spec label="Material">{parsed.material ?? "—"}</Spec>
          <Spec label="Layer height">{parsed.layerHeightMm != null ? `${parsed.layerHeightMm} mm` : "—"}</Spec>
          {timeEstimated ? null : <Spec label="Print time">{formatDuration(parsed.estimatedSeconds)}</Spec>}
          {gramsEstimated ? null : <Spec label="Filament per plate">{round(parsed.totalGrams ?? 0, 2)} g</Spec>}
        </dl>
        {parsed.colourChanges.length > 1 ? (
          <Callout
            tone="info"
            title={`${parsed.colourChanges.length} colours: the file changes filament ${parsed.colourChanges.length - 1} time${parsed.colourChanges.length === 2 ? "" : "s"}`}
          >
            <ol aria-label="Filament per colour" className="tabular-nums">
              {parsed.colourChanges.map((c, i) => (
                <li key={i}>
                  Part {i + 1}: {round(c.grams, 2)} g{" "}
                  <span className="text-ink-muted">
                    · {i === 0 ? "from the bed" : c.fromZ != null ? `from ${round(c.fromZ, 2)} mm` : "after the change"}
                  </span>
                </li>
              ))}
            </ol>
            <p className="pt-1 text-xs">
              {nested
                ? "Choose the filament of each part below."
                : "Choose the filament of each part on the recipe or at Start print."}
            </p>
          </Callout>
        ) : null}
        {gramsEstimated || timeEstimated ? (
          <>
            <Callout tone="warning" title="Check the estimated values">
              This file doesn&apos;t state{" "}
              {gramsEstimated && timeEstimated ? "the grams or the time" : gramsEstimated ? "the grams" : "the time"},
              so the app worked {gramsEstimated && timeEstimated ? "them" : "it"} out. Type the slicer&apos;s number if
              you have it.
            </Callout>
            <div className="grid gap-3 sm:grid-cols-2">
              {gramsEstimated ? (
                <Field
                  id={`${idPrefix}-total-grams`}
                  label="Filament per plate (g)"
                  error={err("confirmed.totalGrams")}
                  hint={
                    <>
                      <Badge tone="warning">Estimated</Badge> {parsed.estimated.totalGrams}
                    </>
                  }
                >
                  <AffixInput
                    id={`${idPrefix}-total-grams`}
                    inputMode="decimal"
                    suffix="g"
                    value={imp.totalGrams}
                    onChange={(e) => imp.changeTotal(e.target.value)}
                  />
                </Field>
              ) : null}
              {timeEstimated ? (
                <Field
                  id={`${idPrefix}-minutes`}
                  label="Print time (minutes)"
                  error={err("confirmed.estimatedSeconds")}
                  hint={
                    <>
                      <Badge tone="warning">Estimated</Badge> {parsed.estimated.estimatedSeconds}
                    </>
                  }
                >
                  <AffixInput
                    id={`${idPrefix}-minutes`}
                    inputMode="numeric"
                    suffix="min"
                    value={imp.minutes}
                    onChange={(e) => imp.setMinutes(e.target.value)}
                  />
                </Field>
              ) : null}
            </div>
          </>
        ) : null}
      </Section>

      <Section nested={nested} title="What's on the plate">
        {rows.map((r, i) => {
          const picked = r.productId ? products.find((p) => String(p.id) === r.productId) : undefined;
          const kind = r.kind ?? picked?.kind ?? "product";
          const changed = !!picked && kind !== picked.kind;
          return (
            <fieldset
              key={i}
              className={cn("flex flex-col gap-3", rows.length > 1 && "rounded-md border border-border p-3")}
            >
              {rows.length > 1 ? <legend className="px-1 text-sm font-semibold">{r.label}</legend> : null}
              <div className="grid gap-3 sm:grid-cols-2">
                <Field id={`${idPrefix}-item-${i}-product`} label="Product or part" error={err(`items.${i}.productId`)}>
                  <select
                    id={`${idPrefix}-item-${i}-product`}
                    value={r.productId}
                    onChange={(e) => update(i, { productId: e.target.value, kind: null })}
                    className="control px-3 text-ink"
                  >
                    <option value="">New item…</option>
                    <ProductGroup label="Products" options={products.filter((p) => p.kind === "product")} />
                    <ProductGroup label="Parts" options={products.filter((p) => p.kind === "part")} />
                  </select>
                </Field>
                <Field id={`${idPrefix}-item-${i}-qty`} label="Pieces on plate" error={err(`items.${i}.qty`)}>
                  <Input
                    id={`${idPrefix}-item-${i}-qty`}
                    inputMode="numeric"
                    value={r.qty}
                    onChange={(e) => update(i, { qty: e.target.value })}
                    className="tabular-nums"
                  />
                </Field>
              </div>
              {r.productId ? null : (
                <Field
                  id={`${idPrefix}-item-${i}-new`}
                  label={kind === "part" ? "New part name" : "New product name"}
                  error={err(`items.${i}.newProductName`)}
                >
                  <Input
                    id={`${idPrefix}-item-${i}-new`}
                    value={r.newName}
                    maxLength={NAME_MAX}
                    invalid={!!err(`items.${i}.newProductName`)}
                    onChange={(e) => update(i, { newName: e.target.value })}
                  />
                </Field>
              )}
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Segmented
                    name={`${idPrefix}-kind-${i}`}
                    legend="Type"
                    options={KINDS}
                    value={kind}
                    onChange={(v) => update(i, { kind: v as Kind })}
                  />
                  <KindNote
                    id={`${idPrefix}-item-${i}-kind`}
                    kind={kind}
                    changed={changed}
                    name={picked?.label}
                    error={err(`items.${i}.kind`)}
                  />
                </div>
                <Field
                  id={`${idPrefix}-item-${i}-grams`}
                  label="Grams per piece"
                  error={err(`items.${i}.gramsPerPiece`)}
                  hint={
                    rows.length > 1
                      ? "For one piece. Splits the cost when the plate has more than one product."
                      : num(r.qty) > 1
                        ? "For one piece, not the whole plate."
                        : undefined
                  }
                >
                  <AffixInput
                    id={`${idPrefix}-item-${i}-grams`}
                    inputMode="decimal"
                    suffix="g"
                    value={r.grams}
                    onChange={(e) => update(i, { grams: e.target.value })}
                    className="tabular-nums"
                  />
                </Field>
              </div>
            </fieldset>
          );
        })}
        {check ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <p
              role="status"
              className={cn("min-w-0 flex-1 basis-64 text-sm font-medium", check.ok ? "text-success" : "text-danger")}
              data-testid="grams-check"
            >
              {gramsCheckMessage(rows, check, plateGrams)}
            </p>
            {check.ok || pieces <= 0 ? null : (
              <Button variant="secondary" onClick={imp.evenSplit}>
                Split evenly · {round(plateGrams / pieces, 2)} g each
              </Button>
            )}
          </div>
        ) : null}
      </Section>

      <Section nested={nested} title="Save as">
        {canVersion ? (
          <Segmented
            key={imp.group ? "version" : "new"}
            name={`${idPrefix}-save-as`}
            legend="Save the file as"
            defaultValue={imp.group ? "version" : "new"}
            options={[
              { value: "new", label: "A new recipe" },
              { value: "version", label: "New version of a recipe" },
            ]}
            onChange={(v) => imp.setGroup(v === "version" ? versionChoices![0] : undefined)}
          />
        ) : null}
        {imp.group && canVersion ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field id={`${idPrefix}-version-of`} label="Recipe">
              <select
                id={`${idPrefix}-version-of`}
                value={imp.group.recipeGroup}
                onChange={(e) => imp.setGroup(versionChoices!.find((g) => g.recipeGroup === e.target.value))}
                className="control px-3 text-ink"
              >
                {versionChoices!.map((g) => (
                  <option key={g.recipeGroup} value={g.recipeGroup}>
                    {g.name}
                  </option>
                ))}
              </select>
            </Field>
            <ChangeNote imp={imp} idPrefix={idPrefix} error={err("changeNote")} />
          </div>
        ) : imp.group ? (
          <ChangeNote imp={imp} idPrefix={idPrefix} error={err("changeNote")} />
        ) : (
          <Field id={`${idPrefix}-recipe-name`} label="Recipe name" error={err("name")}>
            <Input
              id={`${idPrefix}-recipe-name`}
              value={imp.name}
              maxLength={NAME_MAX}
              invalid={!!err("name")}
              onChange={(e) => imp.setName(e.target.value)}
            />
          </Field>
        )}
      </Section>
    </>
  );
}

function ChangeNote({ imp, idPrefix, error }: { imp: GcodeImport; idPrefix: string; error?: string }) {
  return (
    <Field id={`${idPrefix}-change-note`} label="What changed" error={error} optional hint="Saved with this version.">
      <Input
        id={`${idPrefix}-change-note`}
        value={imp.changeNote}
        placeholder="Thicker arms"
        maxLength={500}
        onChange={(e) => imp.setChangeNote(e.target.value)}
      />
    </Field>
  );
}

function Spec({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-ink-muted">{label}</dt>
      <dd className="truncate font-medium">{children}</dd>
    </div>
  );
}

/** A card on Import; inside Start's card, a section divided by a rule (no cards in cards). */
function Section({ nested, title, children }: { nested: boolean; title: string; children: React.ReactNode }) {
  const heading = <h2 className="text-xs font-semibold tracking-wider text-ink-muted uppercase">{title}</h2>;
  return nested ? (
    <section className="flex flex-col gap-4 border-t border-border pt-4">
      {heading}
      {children}
    </section>
  ) : (
    <Card className="flex flex-col gap-4">
      {heading}
      {children}
    </Card>
  );
}

export const KINDS = [
  { value: "product", label: "Product" },
  { value: "part", label: "Part" },
] as const;

function ProductGroup({ label, options }: { label: string; options: ProductOption[] }) {
  if (options.length === 0) return null;
  return (
    <optgroup label={label}>
      {options.map((p) => (
        <option key={p.id} value={p.id}>
          {p.label}
        </option>
      ))}
    </optgroup>
  );
}

/**
 * Under Product / Part (Dec 15): what the choice means. Type belongs to the item, so switching an
 * existing one says it changes everywhere; a refusal from the server shows here.
 */
export function KindNote({
  id,
  kind,
  changed,
  name,
  error,
}: {
  id: string;
  kind: Kind;
  changed: boolean;
  name?: string;
  error?: string;
}) {
  if (error)
    return (
      <p id={`${id}-error`} role="alert" className="text-xs font-medium text-danger">
        {error}
      </p>
    );
  return (
    <p id={`${id}-hint`} className={cn("text-xs", changed ? "font-medium text-warning" : "text-ink-muted")}>
      {changed
        ? kind === "part"
          ? `Makes ${name} a part everywhere: not sold, and its price is cleared.`
          : `Makes ${name} a product everywhere: it can be sold.`
        : kind === "part"
          ? "Not sold. Goes to Parts in stock, for Assemble."
          : "Sold on orders. Goes to Products in stock."}
    </p>
  );
}
