"use client";

import { useRef, useState } from "react";
import { GcodeFormatError, gramsMatch, parseGcodeFile, type ParsedGcode } from "@/lib/gcode";
import { findDuplicateAction } from "@/server/recipes/actions";
import { NAME_MAX } from "@/server/form";
import type { ImportInput } from "@/server/recipes/schema";
import { sha256OfFile, startUpload, type PendingUpload } from "./gcode-client";
import { fillGrams, type GramsRow, num, round, splitEvenly } from "./grams-split";

export { num, round };

export type Kind = "product" | "part";
export type ProductOption = { id: number; label: string; kind: Kind };
export type ImportRow = GramsRow & {
  objectName: string | null;
  label: string;
  productId: string;
  newName: string;
  /** Product or part as chosen on this row (Dec 15); null = the picked item's own type (new: product). */
  kind: Kind | null;
};
export type Duplicate = { id: number; name: string; version: number };
/** The recipe a file becomes a new version of, with its items for pre-filling products. */
export type RecipeGroup = {
  recipeGroup: string;
  name: string;
  items: { objectName: string | null; productId: number }[];
};

/** Plate rows pre-filled from the file's object lines (D40.2); grams per piece filled by fillGrams. */
function rowsFor(parsed: ParsedGcode, previous: RecipeGroup["items"]): ImportRow[] {
  const total = parsed.totalGrams ?? 0;
  const objects = parsed.objects.length ? parsed.objects : [{ rawName: "", displayName: "Item", count: 1 }];
  const rows = objects.map((o): ImportRow => {
    const prev = previous.find((p) => p.objectName && p.objectName === o.rawName);
    return {
      objectName: o.rawName || null,
      label: o.displayName,
      productId: prev ? String(prev.productId) : "",
      newName: prev ? "" : o.displayName.slice(0, NAME_MAX),
      kind: null,
      qty: String(o.count),
      grams: "",
      gramsTyped: false,
    };
  });
  return fillGrams(rows, total);
}

/**
 * Reading a .gcode and filling in what a recipe needs (D14, D17), shared by Import and by
 * Start print's "From a .gcode file". The file is read in the browser; a new (not duplicate)
 * file starts uploading as soon as it is read (Dec 4), so the upload runs while Joe fills in the form.
 */
export function useGcodeImport({
  tolerance,
  initialGroup,
  onParsed,
  upload,
}: {
  tolerance: { grams: number; pct: number };
  initialGroup?: RecipeGroup;
  /** Called after a new (not duplicate) file is read, e.g. to suggest a recipe to version. */
  onParsed?: (parsed: ParsedGcode) => RecipeGroup | undefined;
  /** Sends the file to storage and returns its URL. */
  upload: (file: File) => Promise<string>;
}) {
  const pending = useRef<PendingUpload | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [parsed, setParsed] = useState<ParsedGcode | null>(null);
  const [rows, setRows] = useState<ImportRow[]>([]);
  const [group, setGroupState] = useState<RecipeGroup | undefined>(initialGroup);
  const [name, setName] = useState(initialGroup?.name ?? "");
  const [changeNote, setChangeNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  /** Problems the server found, keyed by payload path ("name", "items.0.qty"). */
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [duplicate, setDuplicate] = useState<Duplicate | null>(null);
  const [reading, setReading] = useState(false);
  // Values the file didn't state (worked out by the app): Joe confirms or types over them.
  const [totalGrams, setTotalGrams] = useState("");
  const [minutes, setMinutes] = useState("");

  /** The whole object or file name, as Joe names his files (Nov 28); never shortened to fit. */
  const defaultName = (p: ParsedGcode, f: File) =>
    (p.objects[0]?.displayName ?? f.name.replace(/\.gcode$/i, "")).slice(0, NAME_MAX);

  async function choose(f: File | null) {
    setError(null);
    setFieldErrors({});
    setDuplicate(null);
    setParsed(null);
    setFile(f);
    if (!f) return;
    setReading(true);
    try {
      const [p, sha] = await Promise.all([parseGcodeFile(f), sha256OfFile(f)]);
      if (p.totalGrams == null) throw new GcodeFormatError("The file has no total grams. Export it again.");
      const dup = await findDuplicateAction(sha);
      const g = initialGroup ?? (dup ? undefined : onParsed?.(p));
      setGroupState(g);
      setParsed(p);
      setTotalGrams(round(p.totalGrams, 2));
      setMinutes(p.estimatedSeconds != null ? String(Math.round(p.estimatedSeconds / 60)) : "");
      setRows(rowsFor(p, g?.items ?? []));
      if (g) setName(g.name);
      else if (!name || !initialGroup) setName(defaultName(p, f));
      setDuplicate(dup);
      // Upload now, in the background; fileUrl() waits for it when Joe saves or starts.
      if (!dup && pending.current?.file !== f) pending.current = startUpload(f, upload);
    } catch (e) {
      setError(e instanceof GcodeFormatError ? e.message : "This file couldn't be read as G-code.");
    } finally {
      setReading(false);
    }
  }

  /** Switch between "new recipe" and "new version of X"; fills products the rows don't have yet. */
  function setGroup(g: RecipeGroup | undefined) {
    setGroupState(g);
    if (g) {
      setName(g.name);
      setRows((rs) =>
        rs.map((r) => {
          if (r.productId) return r;
          const prev = g.items.find((p) => p.objectName && p.objectName === r.objectName);
          return prev ? { ...r, productId: String(prev.productId), newName: "" } : r;
        }),
      );
    } else if (parsed && file) setName(defaultName(parsed, file));
  }

  const gramsEstimated = !!parsed?.estimated.totalGrams;
  const timeEstimated = !!parsed?.estimated.estimatedSeconds;
  const plateGrams = gramsEstimated ? num(totalGrams) : (parsed?.totalGrams ?? NaN);

  /** Editing a field clears the server's message for it. */
  const clear = (...keys: string[]) =>
    setFieldErrors((e) =>
      keys.some((k) => k in e) ? Object.fromEntries(Object.entries(e).filter(([k]) => !keys.includes(k))) : e,
    );

  const FIELD_OF: Record<keyof ImportRow, string | null> = {
    objectName: null,
    label: null,
    productId: "productId",
    newName: "newProductName",
    kind: "kind",
    qty: "qty",
    grams: "gramsPerPiece",
    gramsTyped: null,
  };
  const update = (i: number, patch: Partial<ImportRow>) => {
    clear(
      ...Object.keys(patch).flatMap((k) =>
        FIELD_OF[k as keyof ImportRow] ? [`items.${i}.${FIELD_OF[k as keyof ImportRow]}`] : [],
      ),
    );
    // Typing grams keeps them as typed; any other change re-shares the grams nobody typed.
    const p = "grams" in patch ? { ...patch, gramsTyped: true } : patch;
    setRows((rs) =>
      fillGrams(
        rs.map((r, j) => (j === i ? { ...r, ...p } : r)),
        plateGrams,
      ),
    );
  };

  /** Every piece gets the same share of the plate; clears what was typed. */
  const evenSplit = () => {
    clear(...rows.map((_, i) => `items.${i}.gramsPerPiece`));
    setRows((rs) => splitEvenly(rs, plateGrams));
  };
  const confirmedOk = (!gramsEstimated || num(totalGrams) > 0) && (!timeEstimated || num(minutes) > 0);

  /** Typing a new total re-shares the grams nobody typed, as on first read. */
  function changeTotal(v: string) {
    setTotalGrams(v);
    setRows((rs) => fillGrams(rs, num(v)));
  }

  const filled = rows.every((r) => num(r.qty) > 0 && num(r.grams) > 0 && (r.productId || r.newName.trim()));
  const check =
    plateGrams > 0
      ? gramsMatch(
          rows.map((r) => ({ qty: num(r.qty) || 0, gramsPerPiece: num(r.grams) || 0 })),
          plateGrams,
          tolerance,
        )
      : null;
  /** A new file whose details are complete; a duplicate is never ready (it is used, not imported). */
  const ready = !!file && !!parsed && !duplicate && filled && !!check?.ok && confirmedOk && !!name.trim() && !reading;

  /** The stored file's URL: waits for the background upload (or starts it, e.g. after a duplicate). */
  function fileUrl(): Promise<string> {
    if (!file) return Promise.reject(new Error("No file"));
    if (pending.current?.file !== file) pending.current = startUpload(file, upload);
    return pending.current.get();
  }

  /** The import payload, once the file is uploaded and has a URL. */
  function payload(fileUrl: string): ImportInput {
    return {
      fileUrl,
      fileName: file!.name,
      name: name.trim(),
      recipeGroup: group?.recipeGroup ?? null,
      changeNote: changeNote.trim() || null,
      confirmed: {
        totalGrams: gramsEstimated ? num(totalGrams) : null,
        estimatedSeconds: timeEstimated ? num(minutes) * 60 : null,
      },
      items: rows.map((r) => ({
        productId: r.productId ? Number(r.productId) : null,
        newProductName: r.productId ? null : r.newName.trim(),
        newProductKind: "product",
        ...(r.kind ? { kind: r.kind } : {}),
        objectName: r.objectName,
        qty: num(r.qty),
        gramsPerPiece: num(r.grams),
      })),
    };
  }

  return {
    file,
    parsed,
    rows,
    update,
    evenSplit,
    group,
    setGroup,
    fixedGroup: !!initialGroup,
    name,
    setName: (v: string) => {
      clear("name");
      setName(v);
    },
    changeNote,
    setChangeNote: (v: string) => {
      clear("changeNote");
      setChangeNote(v);
    },
    error,
    setError,
    fieldErrors,
    setFieldErrors,
    duplicate,
    setDuplicate,
    reading,
    totalGrams,
    changeTotal,
    minutes,
    setMinutes,
    gramsEstimated,
    timeEstimated,
    plateGrams,
    check,
    ready,
    choose,
    fileUrl,
    payload,
  };
}

export type GcodeImport = ReturnType<typeof useGcodeImport>;
