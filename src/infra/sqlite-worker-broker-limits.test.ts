import { afterEach, describe, expect, it, vi } from "vitest";
import { readBrokerLimit, SQLITE_BROKER_MIN_BYTES } from "./sqlite-worker-broker-limits.js";

/*
 * RC315: the broker ceilings became env-tunable because they were the binding
 * throughput constraint on a live fleet — `SQLite worker queue capacity
 * reached` fired 6,216 times in one day, and nothing could be tuned without
 * editing and rebuilding the host.
 *
 * The contract that matters is the REJECTION behaviour: a bad env var must
 * fall back to the known-good default rather than throwing at import time
 * (which would take the whole gateway down) or accepting a value that
 * disables backpressure.
 */
const ENV_KEY = "OPENCLAW_TEST_SQLITE_BROKER_LIMIT";

describe("readBrokerLimit", () => {
  afterEach(() => {
    delete process.env[ENV_KEY];
  });

  it("returns the fallback when the variable is unset or blank", () => {
    expect(readBrokerLimit(ENV_KEY, 256, 1)).toBe(256);
    process.env[ENV_KEY] = "   ";
    expect(readBrokerLimit(ENV_KEY, 256, 1)).toBe(256);
  });

  it("reads a valid integer override", () => {
    process.env[ENV_KEY] = "536870912";
    expect(readBrokerLimit(ENV_KEY, 256, 1)).toBe(536_870_912);
  });

  it("falls back rather than throwing on input that would disable backpressure", () => {
    for (const bad of ["nonsense", "Infinity", "-1", "0", "NaN"]) {
      process.env[ENV_KEY] = bad;
      expect(readBrokerLimit(ENV_KEY, 256, 1)).toBe(256);
    }
  });

  it("floors fractional input and honours the minimum", () => {
    process.env[ENV_KEY] = "42.9";
    expect(readBrokerLimit(ENV_KEY, 256, 1)).toBe(42);
    process.env[ENV_KEY] = "5";
    expect(readBrokerLimit(ENV_KEY, 256, SQLITE_BROKER_MIN_BYTES)).toBe(SQLITE_BROKER_MIN_BYTES);
  });

  it("keeps the shipped byte ceiling floor above a single modest request", () => {
    // Guards against a future edit lowering the floor to something that would
    // make every real request "oversized" and permanently rejected.
    expect(SQLITE_BROKER_MIN_BYTES).toBeGreaterThanOrEqual(1024 * 1024);
  });

  it("the broker actually reads the ceiling from the environment (wiring, not just the helper)", async () => {
    /*
     * The regression this pins: the ceilings used to be hardcoded, so an
     * operator triaging a live fleet could not change them without editing and
     * rebuilding the host. Asserting the helper alone would pass even if the
     * broker ignored it, so this re-imports the broker with a distinctive
     * request ceiling and checks the exported constant moved with it.
     */
    process.env.OPENCLAW_SQLITE_WORKER_MAX_REQUESTS_PER_WORKER = "777";
    try {
      vi.resetModules();
      const broker = await import("./sqlite-worker-broker.js");
      expect(broker.SQLITE_WORKER_MAX_REQUESTS_PER_WORKER).toBe(777);
    } finally {
      delete process.env.OPENCLAW_SQLITE_WORKER_MAX_REQUESTS_PER_WORKER;
      vi.resetModules();
    }
    // Default restored on a clean import.
    const reloaded = await import("./sqlite-worker-broker.js");
    expect(reloaded.SQLITE_WORKER_MAX_REQUESTS_PER_WORKER).toBe(128);
  });
});
