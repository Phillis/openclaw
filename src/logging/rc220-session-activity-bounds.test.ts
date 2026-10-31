/*
 * RC220 (2026-10-31): the session-activity indexes must be bounded.
 *
 * Two maps are populated together on every activity touch:
 *   - `diagnosticSessionStates` (diagnostic-session-state.ts) — already bounded
 *     by an idle TTL AND a max-entry cap;
 *   - `activityByRef` / `activityByRunId` (this file) — until RC220, bounded by
 *     neither. Nothing ever removed an entry when a session retired.
 *
 * Measured live consequences (control plane + gateway.log, 2026-10-31):
 *  - `stalled session ... reason=active_work_without_progress` fired forever on
 *    dead keys. 11 of 11 sampled warning keys were MISSING or `done` on
 *    sessions.describe:
 *      agent:oscar:main:r4 / r6 / r7 / r8
 *      agent:billnye:handoff-v2-10:r37 / r38
 *      agent:sara:handoff-v2-5:r213
 *      agent:victor:handoff-v2-4
 *    Every one had no live run — the retained SessionActivity still claimed
 *    activeWorkKind, so the heartbeat sweep classified them as stalled.
 *  - Unbounded retention of the per-session run/tool/model-call maps and their
 *    strings is a growth floor under the gateway heap plateau documented in
 *    ~/.openclaw/defects/heap-rca-20261028/.
 *
 * The contract pinned here:
 *   - activity that owns NO live work and has not progressed within the TTL is
 *     evicted (from byRef, byRunId and the owner registry together);
 *   - activity that still owns live work is NEVER evicted, however old;
 *   - recent activity is kept;
 *   - the index is hard-capped as a backstop.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  activityByRef,
  activityByRunId,
  activeDiagnosticOwners,
  pruneIdleSessionActivity,
  registerSessionActivityRefs,
  resetSessionActivityIndexesForTest,
  sessionActivityIndexSizes,
} from "./diagnostic-run-activity-state.js";

const TTL_MS = 30 * 60 * 1000;

function freshActivity(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: undefined as string | undefined,
    sessionKey: undefined as string | undefined,
    lastProgressAt: Date.now(),
    activeEmbeddedRuns: new Map(),
    activeTools: new Map(),
    activeModelCalls: new Map(),
    activeCoreModelCalls: new Map(),
    recoveredOwnerStartEventCutoffs: new Map(),
    ...overrides,
  };
}

describe("RC220 session activity index bounds", () => {
  // These indexes are module-level singletons shared across tests in the file.
  beforeEach(() => {
    resetSessionActivityIndexesForTest();
  });

  it("evicts stale activity that owns no live work", () => {
    const now = Date.now();
    const activity = freshActivity({
      sessionKey: "agent:test:rc220-stale",
      lastProgressAt: now - TTL_MS - 60_000,
    }) as never;
    registerSessionActivityRefs(activity, {
      sessionKey: "agent:test:rc220-stale",
      runId: "run-rc220-stale",
    });
    expect(sessionActivityIndexSizes().byRef).toBeGreaterThan(0);

    const removed = pruneIdleSessionActivity(now);

    expect(removed).toBeGreaterThan(0);
    expect(activityByRef.get("key:agent:test:rc220-stale")).toBeUndefined();
    // The run index must not keep the evicted activity alive.
    expect(activityByRunId.get("run-rc220-stale")).toBeUndefined();
  });

  it("NEVER evicts aged activity that still owns live work", () => {
    const now = Date.now();
    const activity = freshActivity({
      sessionKey: "agent:test:rc220-live",
      lastProgressAt: now - TTL_MS - 60_000,
      // A real embedded run is outstanding: bookkeeping must survive even
      // though lastProgressAt is ancient, or a live run loses its fences.
      activeEmbeddedRuns: new Map([["work-1", { runId: "run-live" }]]),
    }) as never;
    registerSessionActivityRefs(activity, {
      sessionKey: "agent:test:rc220-live",
      runId: "run-rc220-live",
    });

    pruneIdleSessionActivity(now);

    expect(activityByRef.get("key:agent:test:rc220-live")).toBe(activity);
  });

  it("never evicts an outstanding tool call either", () => {
    const now = Date.now();
    const activity = freshActivity({
      sessionKey: "agent:test:rc220-tool",
      lastProgressAt: now - TTL_MS - 60_000,
      activeTools: new Map([["tool-1", { toolCallId: "t1" }]]),
    }) as never;
    registerSessionActivityRefs(activity, { sessionKey: "agent:test:rc220-tool" });

    pruneIdleSessionActivity(now);

    expect(activityByRef.get("key:agent:test:rc220-tool")).toBe(activity);
  });

  it("keeps recent activity", () => {
    const now = Date.now();
    const activity = freshActivity({
      sessionKey: "agent:test:rc220-fresh",
      lastProgressAt: now - 1_000,
    }) as never;
    registerSessionActivityRefs(activity, { sessionKey: "agent:test:rc220-fresh" });

    pruneIdleSessionActivity(now);

    expect(activityByRef.get("key:agent:test:rc220-fresh")).toBe(activity);
  });

  it("drops the owner registration together with the evicted activity", () => {
    const now = Date.now();
    // Owner generations are opaque object tokens, not strings.
    const generation = {};
    const activity = freshActivity({
      sessionKey: "agent:test:rc220-owner",
      lastProgressAt: now - TTL_MS - 60_000,
    }) as never;
    registerSessionActivityRefs(activity, { sessionKey: "agent:test:rc220-owner" });
    activeDiagnosticOwners.set(generation, {
      activity,
      owner: { kind: "embedded" },
    } as never);

    pruneIdleSessionActivity(now);

    // A dangling owner would re-register the activity refs on the next touch.
    expect(activeDiagnosticOwners.get(generation)).toBeUndefined();
  });

  it("is idempotent — a second sweep removes nothing further", () => {
    const now = Date.now();
    const activity = freshActivity({
      sessionKey: "agent:test:rc220-idem",
      lastProgressAt: now - TTL_MS - 60_000,
    }) as never;
    registerSessionActivityRefs(activity, { sessionKey: "agent:test:rc220-idem" });

    expect(pruneIdleSessionActivity(now)).toBeGreaterThan(0);
    expect(pruneIdleSessionActivity(now)).toBe(0);
  });

  it("the hard-cap backstop drops ALL THREE indexes, not just byRef", () => {
    /*
     * The TTL pass is the primary bound, so the cap path only runs under
     * pathological churn — which is exactly why the leak hid: the first
     * implementation of this backstop deleted only `activityByRef`, leaving
     * the evicted activity reachable through `activityByRunId` and
     * `activeDiagnosticOwners`. The very maps this function exists to bound
     * kept growing in the one scenario it was written for.
     *
     * Keep everything RECENT (so the TTL pass evicts nothing) and push the
     * count past the cap, then assert every index shrank together.
     */
    const now = Date.now();
    const activities: unknown[] = [];
    for (let index = 0; index < 2_100; index += 1) {
      const activity = freshActivity({
        sessionKey: `agent:test:rc220-cap-${index}`,
        lastProgressAt: now - index, // all within TTL, newest first
      }) as never;
      registerSessionActivityRefs(activity, {
        sessionKey: `agent:test:rc220-cap-${index}`,
        runId: `run-rc220-cap-${index}`,
      });
      const generation = { index };
      activeDiagnosticOwners.set(
        generation as never,
        {
          activity,
          owner: { kind: "embedded" },
        } as never,
      );
      activities.push(generation);
    }
    const before = sessionActivityIndexSizes();
    expect(before.byRef).toBeGreaterThan(2_000);
    expect(before.byRunId).toBeGreaterThan(2_000);

    const removed = pruneIdleSessionActivity(now);

    const after = sessionActivityIndexSizes();
    expect(removed).toBeGreaterThan(0);
    // byRef is capped...
    expect(after.byRef).toBeLessThanOrEqual(before.byRef - removed);
    // ...and so are the other two indexes, by the SAME evictions.
    expect(after.byRunId).toBeLessThan(before.byRunId);
    expect(activeDiagnosticOwners.size).toBeLessThan(activities.length);
    /*
     * The strongest form: the run index and owner registry must account for
     * exactly the survivors, so nothing evicted from byRef is still reachable.
     */
    expect(after.byRunId).toBe(after.byRef);
  });
});
