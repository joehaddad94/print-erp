import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type * as schema from "@/db/schema";
import { products, recipeItems, recipes, stockItems } from "@/db/schema";
import { recipeSplit, scaleSplit, type FilamentSplitLine } from "@/lib/filament-split";
import { GcodeFormatError, gramsMatch, parseGcodeFile, type ColourPart, type ParsedGcode } from "@/lib/gcode";
import { updateLogged, type Tx } from "@/server/edits/engine";
import { currentSettings } from "@/server/settings/service";
import { isOwnStorageUrl, putFile, readStoredFile, sha256Hex } from "@/server/storage";
import { ProductKindError, setProductKind } from "@/server/products/service";
import type { ImportInput, OverridesInput } from "./schema";

type Db = PostgresJsDatabase<typeof schema>;

export type Tolerance = { grams: number; pct: number };
export const DEFAULT_TOLERANCE: Tolerance = { grams: 2, pct: 2 };

/** Why an import was refused. `duplicateOf` is set when the same file is already a recipe (R-06). */
export class ImportError extends Error {
  constructor(
    message: string,
    readonly field?: string,
    readonly duplicateOf?: { id: number; name: string; version: number },
  ) {
    super(message);
    this.name = "ImportError";
  }
}

export async function gramsTolerance(db: Db): Promise<Tolerance> {
  const v = (await currentSettings(db)).recipe_grams_tolerance as Partial<Tolerance> | undefined;
  return {
    grams: typeof v?.grams === "number" ? v.grams : DEFAULT_TOLERANCE.grams,
    pct: typeof v?.pct === "number" ? v.pct : DEFAULT_TOLERANCE.pct,
  };
}

/** R-06: an identical file (same SHA-256) already imported as a live recipe version. */
export async function findBySha(db: Db | Tx, sha: string) {
  const [r] = await db
    .select({ id: recipes.id, name: recipes.name, version: recipes.version })
    .from(recipes)
    .where(and(eq(recipes.fileSha256, sha), isNull(recipes.deletedAt)))
    .orderBy(desc(recipes.id))
    .limit(1);
  return r ?? null;
}

function fmt(n: number) {
  return Number(n.toFixed(2)).toString();
}

/**
 * D14/D17: the import. The server re-reads the stored file, hashes it, parses it with the same
 * parser the browser used, checks the grams per item, then saves the version and its items in
 * one transaction. A new file for an existing recipe becomes version N+1 and the current one;
 * old versions are never changed (D9, D15).
 */
export async function importRecipe(
  db: Db,
  input: ImportInput,
  userId?: number,
): Promise<{ id: number; version: number }> {
  const prepared = await prepareImport(db, input);
  return db.transaction((tx) => saveImport(tx, prepared, userId));
}

export type PreparedImport = Awaited<ReturnType<typeof prepareImport>>;

/**
 * The slow, read-only half of an import (fetch the stored file, hash, parse, grams check,
 * thumbnail), done outside any transaction. Start-from-file (Nov 26) runs it before its own
 * transaction, then saves the recipe and starts the job together.
 */
export async function prepareImport(db: Db, input: ImportInput) {
  if (!isOwnStorageUrl(input.fileUrl)) throw new ImportError("The upload didn't arrive. Choose the file again.");
  const bytes = await readStoredFile(input.fileUrl);
  if (!bytes) throw new ImportError("The upload didn't arrive. Choose the file again.");
  const sha = sha256Hex(bytes);
  const dup = await findBySha(db, sha);
  if (dup) throw new ImportError(`This is the same file as ${dup.name} v${dup.version}.`, undefined, dup);

  let parsed: ParsedGcode;
  try {
    parsed = await parseGcodeFile(new Blob([bytes as Uint8Array<ArrayBuffer>]));
  } catch (e) {
    throw new ImportError(e instanceof GcodeFormatError ? e.message : "This file couldn't be read as G-code.");
  }
  // Values the file didn't state: Joe's confirmed number wins over the app's estimate.
  const estimatedValues = { ...parsed.estimated };
  const typed = input.confirmed;
  if (parsed.estimated.totalGrams && typed?.totalGrams != null) {
    if (Math.abs(typed.totalGrams - (parsed.totalGrams ?? 0)) > 0.005)
      estimatedValues.totalGrams = `Typed at import (the app's estimate was ${fmt(parsed.totalGrams ?? 0)} g).`;
    parsed = { ...parsed, totalGrams: typed.totalGrams };
  }
  if (parsed.estimated.estimatedSeconds && typed?.estimatedSeconds != null) {
    if (Math.abs(typed.estimatedSeconds - (parsed.estimatedSeconds ?? 0)) >= 60)
      estimatedValues.estimatedSeconds = `Typed at import (the app's estimate was ${Math.round((parsed.estimatedSeconds ?? 0) / 60)} min).`;
    parsed = { ...parsed, estimatedSeconds: typed.estimatedSeconds };
  }
  if (parsed.totalGrams == null) throw new ImportError("The file has no total grams. Export it again from the slicer.");

  const tol = await gramsTolerance(db);
  const check = gramsMatch(
    input.items.map((i) => ({ qty: i.qty, gramsPerPiece: i.gramsPerPiece })),
    parsed.totalGrams,
    tol,
  );
  if (!check.ok)
    throw new ImportError(
      `The pieces add up to ${fmt(check.sum)} g, but the plate uses ${fmt(parsed.totalGrams)} g: ` +
        `${fmt(Math.abs(check.gap))} g ${check.gap > 0 ? "too much" : "missing"}. Grams per piece is for one piece.`,
      "items",
    );

  const thumb = parsed.thumbnails[0];
  const thumbnailBlobUrl = thumb
    ? await putFile(`thumbnails/${sha.slice(0, 16)}.png`, Buffer.from(thumb.base64Png, "base64"), "image/png")
    : null;

  return { input, bytesLength: bytes.byteLength, sha, parsed, estimatedValues, thumbnailBlobUrl };
}

/** The write half of an import: one version and its items, inside the caller's transaction. */
export async function saveImport(
  tx: Tx,
  { input, bytesLength, sha, parsed, estimatedValues, thumbnailBlobUrl }: PreparedImport,
  userId?: number,
): Promise<{ id: number; version: number }> {
  {
    // The same file may have been saved since prepareImport looked (two taps, two tabs).
    const dup = await findBySha(tx, sha);
    if (dup) throw new ImportError(`This is the same file as ${dup.name} v${dup.version}.`, undefined, dup);
    let version = 1;
    let recipeGroup: string | undefined;
    if (input.recipeGroup) {
      const versions = await tx
        .select({ id: recipes.id, version: recipes.version })
        .from(recipes)
        .where(eq(recipes.recipeGroup, input.recipeGroup))
        .for("update");
      if (versions.length === 0) throw new ImportError("That recipe no longer exists.");
      version = Math.max(...versions.map((v) => v.version)) + 1;
      recipeGroup = input.recipeGroup;
      await tx
        .update(recipes)
        .set({ isCurrent: false, updatedAt: new Date() })
        .where(and(eq(recipes.recipeGroup, input.recipeGroup), eq(recipes.isCurrent, true)));
    }

    const productIds: number[] = [];
    for (const [i, item] of input.items.entries()) {
      if (item.productId != null) {
        const [live] = await tx
          .select({ id: products.id })
          .from(products)
          .where(and(eq(products.id, item.productId), isNull(products.deletedAt)));
        if (!live) throw new ImportError("One of the products was deleted. Pick another.", "items");
        // Dec 15: product or part is the item's own type; changing it here changes it everywhere.
        if (item.kind) {
          try {
            await setProductKind(tx, item.productId, item.kind, userId);
          } catch (e) {
            if (e instanceof ProductKindError) throw new ImportError(e.message, `items.${i}.kind`);
            throw e;
          }
        }
        productIds.push(item.productId);
        continue;
      }
      const [p] = await tx
        .insert(products)
        .values({ name: item.newProductName!, kind: item.kind ?? item.newProductKind })
        .returning({ id: products.id });
      productIds.push(p!.id);
    }

    const [r] = await tx
      .insert(recipes)
      .values({
        name: input.name,
        ...(recipeGroup ? { recipeGroup } : {}),
        version,
        isCurrent: true,
        changeNote: input.changeNote,
        fileBlobUrl: input.fileUrl,
        fileName: input.fileName,
        fileSizeBytes: bytesLength,
        fileSha256: sha,
        parser: parsed.parser,
        parserVersion: parsed.parserVersion,
        slicerName: parsed.slicerName,
        slicerVersion: parsed.slicerVersion,
        printerModel: parsed.printerModel,
        nozzleMm: parsed.nozzleMm,
        material: parsed.material,
        layerHeightMm: parsed.layerHeightMm,
        totalGrams: parsed.totalGrams,
        totalMetres: parsed.totalMm == null ? null : parsed.totalMm / 1000,
        estimatedSeconds: parsed.estimatedSeconds,
        nozzleTempC: parsed.nozzleTempC == null ? null : Math.round(parsed.nozzleTempC),
        bedTempC: parsed.bedTempC == null ? null : Math.round(parsed.bedTempC),
        thumbnailBlobUrl,
        rawHeader: parsed.rawHeader,
        estimatedValues,
        colourChanges: parsed.colourChanges,
        filamentSplit: input.filamentSplit?.some((l) => l.filamentId != null)
          ? scaleSplit(input.filamentSplit, parsed.totalGrams!)
          : null,
      })
      .returning({ id: recipes.id, version: recipes.version });

    await tx.insert(recipeItems).values(
      input.items.map((item, i) => ({
        recipeId: r!.id,
        productId: productIds[i]!,
        objectName: item.objectName,
        qtyOnPlate: item.qty,
        gramsPerPiece: item.gramsPerPiece,
      })),
    );
    return { id: r!.id, version: r!.version };
  }
}

/** A recipe that prints a deleted product is hidden with it (Products → Delete, owner only). */
export const printsNoDeletedProduct = sql`not exists (select 1 from recipe_items ri join products p on p.id = ri.product_id
  where ri.recipe_id = ${recipes.id} and ri.deleted_at is null and p.deleted_at is not null)`;

/** Current version of every recipe, newest first. */
export async function listRecipes(db: Db) {
  const rows = await db
    .select()
    .from(recipes)
    .where(and(eq(recipes.isCurrent, true), isNull(recipes.deletedAt), printsNoDeletedProduct))
    .orderBy(asc(recipes.name));
  const items = rows.length
    ? await itemsFor(
        db,
        rows.map((r) => r.id),
      )
    : [];
  return rows.map((r) => ({ ...r, items: items.filter((i) => i.recipeId === r.id) }));
}

export async function itemsFor(db: Db, recipeIds: number[]) {
  return db
    .select({
      id: recipeItems.id,
      recipeId: recipeItems.recipeId,
      productId: recipeItems.productId,
      productName: products.name,
      productVariant: products.variant,
      productKind: products.kind,
      objectName: recipeItems.objectName,
      qtyOnPlate: recipeItems.qtyOnPlate,
      gramsPerPiece: recipeItems.gramsPerPiece,
    })
    .from(recipeItems)
    .innerJoin(products, eq(products.id, recipeItems.productId))
    .where(and(inArray(recipeItems.recipeId, recipeIds), isNull(recipeItems.deletedAt)))
    .orderBy(asc(recipeItems.id));
}

export async function getRecipe(db: Db, id: number) {
  const [found] = await db
    .select()
    .from(recipes)
    .where(and(eq(recipes.id, id), isNull(recipes.deletedAt)));
  if (!found) return null;
  const r = { ...found, colourChanges: await ensureColourChanges(db, found) };
  const [items, versions] = await Promise.all([
    itemsFor(db, [id]),
    db
      .select({
        id: recipes.id,
        version: recipes.version,
        isCurrent: recipes.isCurrent,
        uploadedAt: recipes.uploadedAt,
        changeNote: recipes.changeNote,
        fileName: recipes.fileName,
      })
      .from(recipes)
      .where(and(eq(recipes.recipeGroup, r.recipeGroup), isNull(recipes.deletedAt)))
      .orderBy(desc(recipes.version)),
  ]);
  return { ...r, items, versions };
}

/**
 * Colour changes of a recipe saved before Dec 4: read once from its stored file and kept.
 * A file that can't be read counts as one filament ([]), so it is never fetched again.
 */
export async function ensureColourChanges(
  db: Db,
  r: { id: number; colourChanges: ColourPart[] | null; fileBlobUrl: string; totalGrams: number | null },
): Promise<ColourPart[]> {
  if (r.colourChanges) return r.colourChanges;
  let found: ColourPart[] = [];
  try {
    const bytes = await readStoredFile(r.fileBlobUrl);
    if (bytes) {
      const parsed = await parseGcodeFile(new Blob([bytes as Uint8Array<ArrayBuffer>]));
      found = parsed.colourChanges;
      // The saved total wins (it may be typed at import): parts keep their share of it.
      if (found.length && r.totalGrams != null) {
        const scaled = scaleSplit(
          found.map((c) => ({ grams: c.grams, filamentId: null })),
          r.totalGrams,
        );
        found = found.map((c, i) => ({ ...c, grams: scaled[i]!.grams }));
      }
    }
  } catch {
    found = [];
  }
  await db.update(recipes).set({ colourChanges: found }).where(eq(recipes.id, r.id));
  return found;
}

async function currentRecipe(tx: Tx, id: number) {
  const [r] = await tx
    .select()
    .from(recipes)
    .where(and(eq(recipes.id, id), isNull(recipes.deletedAt)));
  if (!r) throw new ImportError("Recipe not found.");
  if (!r.isCurrent) throw new ImportError("Only the current version can be changed. Older versions are history.");
  return r;
}

/**
 * D15: overrides change the current version in place, are logged, and apply to future jobs only.
 * New actual grams move every filament part in proportion (Dec 4).
 */
export async function updateOverrides(db: Db, id: number, o: OverridesInput, userId?: number) {
  return db.transaction(async (tx) => {
    const r = await currentRecipe(tx, id);
    const plate = o.gramsOverride ?? r.totalGrams;
    const filamentSplit =
      r.filamentSplit?.length && plate != null ? scaleSplit(r.filamentSplit, plate) : r.filamentSplit;
    return updateLogged(tx, recipes, id, { ...o, filamentSplit }, { userId });
  });
}

/**
 * Joe's filament per part (Dec 4), edited on the recipe: logged like any edit (D13). The parts'
 * grams become the plate's grams: a total that differs from the file's is saved as actual grams.
 */
export async function saveFilamentSplit(
  db: Db | Tx,
  id: number,
  lines: FilamentSplitLine[],
  opts: { userId?: number; reason?: string } = {},
) {
  const run = async (tx: Tx) => {
    const r = await currentRecipe(tx, id);
    await checkFilaments(
      tx,
      lines.map((l) => l.filamentId),
    );
    const sum = Math.round(lines.reduce((s, l) => s + l.grams, 0) * 100) / 100;
    const gramsOverride = r.totalGrams != null && Math.abs(sum - r.totalGrams) < 0.05 ? null : sum;
    return updateLogged(
      tx,
      recipes,
      id,
      {
        filamentSplit: lines.map((l) => ({ grams: l.grams, filamentId: l.filamentId, fromZ: l.fromZ ?? null })),
        gramsOverride,
      },
      { userId: opts.userId, reason: opts.reason ?? null },
    );
  };
  // Inside a caller's transaction this is a savepoint.
  return (db as Db).transaction(run);
}

/** Every chosen filament must be a live filament stock item. */
export async function checkFilaments(tx: Db | Tx, ids: (number | null)[]) {
  const wanted = [...new Set(ids.filter((v): v is number => v != null))];
  if (!wanted.length) return;
  const found = await tx
    .select({ id: stockItems.id })
    .from(stockItems)
    .where(and(inArray(stockItems.id, wanted), eq(stockItems.type, "filament"), isNull(stockItems.deletedAt)));
  if (found.length !== wanted.length) throw new ImportError("One of the filaments was deleted. Choose another.");
}

/** A recipe's filament per part, scaled to its plate grams (see recipeSplit). */
export function splitOf(r: {
  colourChanges: ColourPart[] | null;
  filamentSplit: FilamentSplitLine[] | null;
  gramsOverride: number | null;
  totalGrams: number | null;
}) {
  return recipeSplit({ ...r, plateGrams: r.gramsOverride ?? r.totalGrams });
}

/** Grams one plate uses: the override if set, else the file's total (D15, D23). */
export function plateGrams(r: { gramsOverride: number | null; totalGrams: number | null }) {
  return r.gramsOverride ?? r.totalGrams;
}
