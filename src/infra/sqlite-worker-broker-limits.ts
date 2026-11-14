/**
 * RC315 (2026-11-13): env-tunable ceilings for the SQLite worker broker.
 *
 * These were hardcoded, and on this fleet they are the binding throughput
 * constraint: `SQLite worker queue capacity reached` fired **6,216 times in a
 * single day** (437 that morning — 14x growth) against 12 GB of agent
 * databases (oscar alone 2.5 GB). Measured downstream symptoms the same day:
 * `memory-core`'s `before_prompt_build` handler timed out after 15 s x42 (it
 * blocks on agent-DB write admission, so a saturated queue spends 15 s of a
 * real user turn), 3,203 slow session-lifecycle operations, and 34
 * `database is locked`.
 *
 * Nothing could be tuned without editing and rebuilding the host, which is a
 * poor fit for an operator triaging a live fleet. The three ceilings now read
 * from the environment.
 *
 * DEFAULTS ARE UNCHANGED, so behaviour is identical unless an operator opts
 * in. Raising the byte budget costs resident memory directly: entries are
 * retained in the broker until a worker drains them, so the ceiling is a
 * memory commitment, not a free throughput knob.
 */

/** Absolute floor: below this the broker could not hold one modest request. */
export const SQLITE_BROKER_MIN_BYTES = 1024 * 1024;

/**
 * Reads a positive integer from `key`, falling back to `fallback` for a
 * missing, empty, non-finite, negative, or fractional value.
 *
 * Deliberately lenient about *rejecting* (never throws at import time): a
 * broker that refuses to construct because of a typo in an env var would take
 * the whole gateway down, which is a far worse failure than ignoring the value
 * and keeping the known-good default.
 */
export function readBrokerLimit(key: string, fallback: number, minimum: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return fallback;
  }
  return Math.max(minimum, Math.floor(parsed));
}
