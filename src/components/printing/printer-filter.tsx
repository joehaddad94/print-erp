"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";

/** Prints list: pick one printer. A select, not pills, so a shop with many printers stays one row. */
export function PrinterFilter({ printers, current }: { printers: [id: string, name: string][]; current?: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  return (
    <label className="flex items-center gap-2 text-sm text-ink-muted">
      <span className="sr-only sm:not-sr-only">Printer</span>
      <select
        aria-label="Printer"
        value={current ?? ""}
        onChange={(e) => {
          const sp = new URLSearchParams(params);
          if (e.target.value) sp.set("printer", e.target.value);
          else sp.delete("printer");
          const s = sp.toString();
          router.push(s ? `${pathname}?${s}` : pathname);
        }}
        className="control max-w-56 pr-8 text-ink"
      >
        <option value="">All printers</option>
        {printers.map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}
