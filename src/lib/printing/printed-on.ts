/**
 * "Printed on" at Start (Joe, Dec 30): a print logged after the fact keeps the time it really
 * printed. The field is a datetime-local in Lebanon time; empty means now.
 */
export const PRINT_TZ = "Asia/Beirut";

/** Minutes the zone is ahead of UTC at that instant (Beirut: +120 in winter, +180 in summer). */
function offsetMinutes(at: Date, timeZone = PRINT_TZ): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!, +parts.second!);
  return Math.round((asUtc - at.getTime()) / 60_000);
}

/** Pure: "2026-12-28T10:15" read as Lebanon time → that instant. Null when it isn't a date and time. */
export function parsePrintedOn(text: string, timeZone = PRINT_TZ): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  if (new Date(guess).getUTCDate() !== d) return null;
  // Two passes settle the offset on either side of a clock change.
  let at = guess - offsetMinutes(new Date(guess), timeZone) * 60_000;
  at = guess - offsetMinutes(new Date(at), timeZone) * 60_000;
  return new Date(at);
}

/** Pure: an instant as the field's value in Lebanon time, "2026-12-28T10:15". */
export function printedOnValue(at: Date, timeZone = PRINT_TZ): string {
  const local = new Date(at.getTime() + offsetMinutes(at, timeZone) * 60_000);
  return local.toISOString().slice(0, 16);
}
