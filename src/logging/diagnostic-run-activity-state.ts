import type {
  CoreModelRequestOwnerGeneration,
  DiagnosticEmbeddedRunOwner,
} from "../infra/diagnostic-model-request-provenance.js";
import {
  type DiagnosticArgumentChurnActivity,
  mergeArgumentChurnActivity,
  recordDiagnosticActivityProgress,
} from "./diagnostic-argument-churn-activity.js";
import {
  type DiagnosticRepeatedRequestActivity,
  mergeRepeatedRequestActivity,
} from "./diagnostic-repeated-request-activity.js";
import {
  queueRecoveryCutoffCleanup,
  shouldIgnoreRecoveredOwnerStartEvent,
  type DiagnosticRecoveryActivity,
} from "./diagnostic-run-activity-recovery.js";

export type SessionActivity = DiagnosticArgumentChurnActivity &
  DiagnosticRepeatedRequestActivity &
  DiagnosticRecoveryActivity & {
    sessionId?: string;
    sessionKey?: string;
    lastProgressAt: number;
    lastProgressReason?: string;
  };

export type DiagnosticBackendActivity = {
  deadlineAtMs: number;
  assertCurrent: () => void;
};

export type DiagnosticOwnerRegistration = {
  activity: SessionActivity;
  owner: DiagnosticEmbeddedRunOwner;
  backendActivity?: DiagnosticBackendActivity;
  retryWait?: {
    deadlineAtMs: number;
    assertCurrent: () => void;
    close: () => void;
  };
};

export const activityByRef = new Map<string, SessionActivity>();
export const activityByRunId = new Map<string, SessionActivity>();
/*
 * RC220: bounds for the activity indexes. Mirrors diagnostic-session-state.ts
 * (SESSION_STATE_TTL_MS = 30 min, SESSION_STATE_MAX_ENTRIES = 2000) so the two
 * maps age out on the same timescale and one cannot outlive the other.
 */
const SESSION_ACTIVITY_TTL_MS = 30 * 60 * 1000;
const SESSION_ACTIVITY_MAX_ENTRIES = 2000;
export const embeddedRunIndex = {
  remove(activity: SessionActivity, workKey: string): void {
    const embeddedRun = activity.activeEmbeddedRuns.get(workKey);
    if (!embeddedRun) {
      return;
    }
    activity.activeEmbeddedRuns.delete(workKey);
    const runIdStillActive = Array.from(activity.activeEmbeddedRuns.values()).some(
      (candidate) => candidate.runId === embeddedRun.runId,
    );
    if (!runIdStillActive && activityByRunId.get(embeddedRun.runId) === activity) {
      activityByRunId.delete(embeddedRun.runId);
    }
  },
  clear(activity: SessionActivity): void {
    // Every local owner is leaving; only retain indexes now owned by another activity.
    for (const { runId } of activity.activeEmbeddedRuns.values()) {
      if (activityByRunId.get(runId) === activity) {
        activityByRunId.delete(runId);
      }
    }
    activity.activeEmbeddedRuns.clear();
  },
};
export const activeDiagnosticOwners = new Map<
  CoreModelRequestOwnerGeneration,
  DiagnosticOwnerRegistration
>();
export function sessionRefs(params: { sessionId?: string; sessionKey?: string }): string[] {
  const refs: string[] = [];
  const sessionId = params.sessionId?.trim();
  const sessionKey = params.sessionKey?.trim();
  if (sessionId) {
    refs.push(`id:${sessionId}`);
  }
  if (sessionKey) {
    refs.push(`key:${sessionKey}`);
  }
  return refs;
}

export function registerSessionActivityRefs(
  activity: SessionActivity,
  params: { sessionId?: string; sessionKey?: string; runId?: string; seq?: number },
): void {
  activity.sessionId ??= params.sessionId;
  activity.sessionKey ??= params.sessionKey;
  for (const ref of sessionRefs(params)) {
    activityByRef.set(ref, activity);
  }
  if (params.runId && !shouldIgnoreRecoveredOwnerStartEvent(activity, params)) {
    activityByRunId.set(params.runId, activity);
  }
}

function replaceSessionActivityReferences(source: SessionActivity, target: SessionActivity): void {
  for (const index of [activityByRef, activityByRunId]) {
    for (const [key, activity] of index) {
      if (activity === source) {
        index.set(key, target);
      }
    }
  }
}

function mergeSessionActivity(target: SessionActivity, source: SessionActivity): void {
  target.sessionId ??= source.sessionId;
  target.sessionKey ??= source.sessionKey;
  for (const [key, embeddedRun] of source.activeEmbeddedRuns) {
    const existing = target.activeEmbeddedRuns.get(key);
    if (existing && existing.runId !== embeddedRun.runId) {
      embeddedRunIndex.remove(target, key);
    }
    target.activeEmbeddedRuns.set(key, embeddedRun);
  }
  for (const [key, tool] of source.activeTools) {
    target.activeTools.set(key, tool);
  }
  for (const [key, modelCall] of source.activeModelCalls) {
    target.activeModelCalls.set(key, modelCall);
  }
  for (const [generation, modelCalls] of source.activeCoreModelCalls) {
    target.activeCoreModelCalls.set(generation, modelCalls);
  }
  for (const registration of activeDiagnosticOwners.values()) {
    if (registration.activity === source) {
      registration.activity = target;
    }
  }
  for (const [ownerRef, cutoff] of source.recoveredOwnerStartEventCutoffs) {
    target.recoveredOwnerStartEventCutoffs.set(
      ownerRef,
      Math.max(cutoff, target.recoveredOwnerStartEventCutoffs.get(ownerRef) ?? 0),
    );
  }
  queueRecoveryCutoffCleanup(target);
  const sourceProgressIsNewer =
    source.lastProgressSequence !== undefined
      ? target.lastProgressSequence === undefined ||
        source.lastProgressSequence > target.lastProgressSequence
      : target.lastProgressSequence === undefined && source.lastProgressAt > target.lastProgressAt;
  if (sourceProgressIsNewer) {
    target.lastProgressAt = source.lastProgressAt;
    target.lastProgressReason = source.lastProgressReason;
    target.lastProgressSequence = source.lastProgressSequence;
  }
  mergeArgumentChurnActivity(target, source);
  mergeRepeatedRequestActivity(target, source);
  replaceSessionActivityReferences(source, target);
}

export function resolveSessionActivity(params: {
  sessionId?: string;
  sessionKey?: string;
  runId?: string;
  seq?: number;
  create?: boolean;
}): SessionActivity | undefined {
  let activity = params.runId ? activityByRunId.get(params.runId) : undefined;
  const refs = sessionRefs(params);

  for (const ref of refs) {
    const byRef = activityByRef.get(ref);
    if (!byRef) {
      continue;
    }
    if (!activity) {
      activity = byRef;
    } else if (activity !== byRef) {
      mergeSessionActivity(activity, byRef);
    }
  }

  if (activity) {
    registerSessionActivityRefs(activity, params);
    return activity;
  }

  // Run-only signals can update existing activity, but cannot own session state.
  if (!params.create || refs.length === 0) {
    return undefined;
  }

  const created: SessionActivity = {
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    activeEmbeddedRuns: new Map(),
    activeTools: new Map(),
    activeModelCalls: new Map(),
    activeCoreModelCalls: new Map(),
    recoveredOwnerStartEventCutoffs: new Map(),
    lastProgressAt: Date.now(),
  };
  registerSessionActivityRefs(created, params);
  return created;
}

export function touchSessionActivity(
  activity: SessionActivity,
  reason: string,
  now = Date.now(),
): void {
  activity.lastProgressAt = now;
  activity.lastProgressReason = reason;
  recordDiagnosticActivityProgress(activity);
}

/**
 * RC220 (2026-10-31): bound the session-activity indexes.
 *
 * WHY THIS EXISTS. `activityByRef` and `activityByRunId` are populated by
 * `registerSessionActivityRefs` on every activity touch, but nothing ever
 * removed an entry when a session retired. By contrast the sibling
 * `diagnosticSessionStates` map IS bounded (TTL for idle states + a max-entry
 * cap, diagnostic-session-state.ts). The asymmetry had two live consequences
 * on 2026-10-31:
 *
 *  1. FALSE STALL WARNINGS ON DEAD SESSIONS. The heartbeat sweep iterates
 *     retired session keys, finds a retained `SessionActivity` still claiming
 *     `activeWorkKind`, and emits `stalled session ...
 *     reason=active_work_without_progress` forever. Measured: 11 of 11 sampled
 *     warning keys across `agent:oscar:main:r4/r6/r7/r8`,
 *     `agent:billnye:handoff-v2-10:r37/r38` and
 *     `agent:sara:handoff-v2-5:r213` were `MISSING`/`done` on
 *     `sessions.describe` — every one of them had no live run.
 *  2. UNBOUNDED RETENTION. Each retained activity holds its run maps, tool
 *     maps, model-call maps and the associated strings. One entry per
 *     session-key ref ever seen, for the process lifetime — a growth floor
 *     under the heap plateau described in
 *     ~/.openclaw/defects/heap-rca-20261028/
 *
 * The rule mirrors the state map: drop activity whose last progress is older
 * than the TTL AND which owns no live work (no embedded runs, tools or model
 * calls outstanding). Age alone is never enough — an idle-but-live run must
 * keep its bookkeeping.
 */
export function pruneIdleSessionActivity(now = Date.now()): number {
  let removed = 0;
  const stale: SessionActivity[] = [];
  for (const [ref, activity] of activityByRef) {
    if (now - activity.lastProgressAt <= SESSION_ACTIVITY_TTL_MS) {
      continue;
    }
    // Never evict a session that still owns live work.
    if (
      activity.activeEmbeddedRuns.size > 0 ||
      activity.activeTools.size > 0 ||
      activity.activeModelCalls.size > 0 ||
      activity.activeCoreModelCalls.size > 0
    ) {
      continue;
    }
    activityByRef.delete(ref);
    stale.push(activity);
    removed += 1;
  }
  if (stale.length > 0) {
    const dropped = new Set(stale);
    for (const [runId, activity] of activityByRunId) {
      if (dropped.has(activity)) {
        activityByRunId.delete(runId);
      }
    }
    for (const [generation, registration] of activeDiagnosticOwners) {
      if (dropped.has(registration.activity)) {
        activeDiagnosticOwners.delete(generation);
      }
    }
  }
  // Hard cap as a backstop for refs that never age out (e.g. a stuck clock or
  // a pathological churn of freshly-created dead keys). Oldest progress first,
  // and NEVER an activity that still owns live work — the TTL pass above is
  // the primary bound; this only exists to survive pathological churn, so it
  // must not be able to strand an outstanding run.
  if (activityByRef.size > SESSION_ACTIVITY_MAX_ENTRIES) {
    const ordered = Array.from(activityByRef.entries())
      .filter(
        ([, activity]) =>
          activity.activeEmbeddedRuns.size === 0 &&
          activity.activeTools.size === 0 &&
          activity.activeModelCalls.size === 0 &&
          activity.activeCoreModelCalls.size === 0,
      )
      .toSorted((a, b) => a[1].lastProgressAt - b[1].lastProgressAt);
    /*
     * Every eviction must drop the activity from ALL THREE indexes, exactly
     * like the TTL pass above. A previous version of this backstop deleted
     * only `activityByRef`, which left the evicted object reachable through
     * `activityByRunId` and `activeDiagnosticOwners` — so the very maps this
     * function exists to bound kept growing under pathological churn. Capped
     * evictions are rare (the TTL pass is the primary bound), which is why it
     * hid: the leak only manifests in exactly the scenario the backstop was
     * written for.
     */
    const cappedOut = new Set<SessionActivity>();
    for (const [ref, activity] of ordered) {
      if (activityByRef.size <= SESSION_ACTIVITY_MAX_ENTRIES) {
        break;
      }
      activityByRef.delete(ref);
      cappedOut.add(activity);
      removed += 1;
    }
    if (cappedOut.size > 0) {
      for (const [runId, activity] of activityByRunId) {
        if (cappedOut.has(activity)) {
          activityByRunId.delete(runId);
        }
      }
      for (const [generation, registration] of activeDiagnosticOwners) {
        if (cappedOut.has(registration.activity)) {
          activeDiagnosticOwners.delete(generation);
        }
      }
    }
  }
  return removed;
}

export function sessionActivityIndexSizes(): { byRef: number; byRunId: number } {
  return { byRef: activityByRef.size, byRunId: activityByRunId.size };
}

/** Test-only: clear both indexes so bounds tests start from a known state. */
export function resetSessionActivityIndexesForTest(): void {
  activityByRef.clear();
  activityByRunId.clear();
  activeDiagnosticOwners.clear();
}

/**
 * Fork (RC220): fail-open wrapper for the heartbeat. A prune failure must never
 * break the liveness heartbeat, and the call site stays one line inside an
 * already oversized function.
 */
export function pruneIdleSessionActivityFailOpen(
  now = Date.now(),
  diag?: { debug: (message: string) => void },
): void {
  try {
    pruneIdleSessionActivity(now);
  } catch (error) {
    diag?.debug(`session activity prune failed: ${String(error)}`);
  }
}
