// Event time of an observation (spec/README.md section 12.1). Only values from
// the log are read: the payload's occurred_at and the header's ts, never the
// wall clock. Both are fixed-width UTC timestamps (the schema checks the
// format), so string order is time order.

/** true when occurred_at is absent or not later than the record's own ts (12.1); otherwise verify reports bad_occurred_at. */
export function occurredAtOk(ts: string, occurredAt: string | undefined): boolean {
  return occurredAt === undefined || occurredAt <= ts;
}

/**
 * Effective event time `et(o)`: occurred_at when present and not later than ts, else ts. A value later than ts
 * counts as absent, so replay treats a bad_occurred_at line like one without the field.
 */
export function eventTime(ts: string, occurredAt: string | undefined): string {
  return occurredAt !== undefined && occurredAtOk(ts, occurredAt) ? occurredAt : ts;
}
