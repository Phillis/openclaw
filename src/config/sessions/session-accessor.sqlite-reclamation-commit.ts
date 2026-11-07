import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseSync } from "node:sqlite";
import {
  retainSqliteWriteAdmissionService,
  withSqliteWriteAdmissionService,
} from "../../infra/sqlite-transaction.js";

/*
 * RC218 (2026-10-31, hedge/session RCA 2026-10-30): how long the reclamation
 * worker waits for the owner to authorize a commit before it refuses.
 *
 * Why 60s and not 5s: this wait is an `Atomics.wait` on a SharedArrayBuffer
 * arbitrated by the OWNER thread, so the timeout has to survive the owner's
 * V8 mark-compact pauses — the pause IS the queue. Measured over the 72h to
 * 2026-10-31 04:43Z (5,261 `liveness heartbeat delayed` samples, i.e. stalls
 * that actually occurred):
 *
 *   p50   2.98s | p90  16.4s | p99  48.3s | max 438s
 *
 * At the previous 5s value roughly half of all observed stalls exceeded the
 * budget, so a busy-but-healthy gateway refused commits, threw
 * "SQLite session reclamation commit checkpoint expired", and every
 * `sessions.*` call then answered UNAVAILABLE with the advice
 * "Stop the Gateway ... and restart". Measured consequence: 10,814 such
 * expiries in the durable log, and 17 of 58 restarts in the 72h window were
 * coordinated SIGTERMs preceded <=10 min by exactly this burst — each restart
 * then stalls the controller past the 30s family-lease TTL, bumping the lease
 * generation and quarantining every in-flight assignment as stale
 * (33 `startup_recovery_quarantine` aborts on 10-30, 41 on 10-28; ~51 min of
 * wall clock destroyed per incident).
 *
 * 60s sits above p99 (48.3s) while staying small next to the worker's own
 * liveness/reclaim intervals, so a genuinely dead or wedged owner still fails
 * in bounded time and the existing fail-closed semantics are unchanged — this
 * widens the decision window only, never the authorization predicate.
 */
const COMMIT_DECISION_TIMEOUT_MS = 60_000;
const WAITING = 0;
const REJECTED = 2;
const COMMITTING = 3;
const SETTLED = 4;
const REQUESTED = 5;

/** A refused request may reuse its connection only after native rollback is confirmed. */
export class SqliteReclamationRequestRefusedError extends Error {}

/** Preserve the reclamation owner's context when an unrelated synchronous writer helps. */
export async function withSqliteReclamationAuthorization<T>(
  buffer: SharedArrayBuffer,
  database: DatabaseSync | string,
  assertCurrent: () => void,
  run: (authorize: () => void) => Promise<T>,
): Promise<T> {
  const shared = new Int32Array(buffer);
  const inOwnerContext = AsyncLocalStorage.snapshot();
  let consumed = false;
  let failure: { error: unknown } | undefined;
  const authorize = () => {
    if (failure) {
      throw failure.error;
    }
    if (consumed) {
      return;
    }
    consumed = true;
    try {
      inOwnerContext(() => {
        assertCurrent();
        // Acceptance is the commit edge. Pending revocation wins this race;
        // accepted work keeps its writer permit and lifetime through native settlement.
        if (Atomics.compareExchange(shared, 0, REQUESTED, COMMITTING) !== REQUESTED) {
          throw new Error("SQLite session reclamation commit checkpoint expired");
        }
        Atomics.notify(shared, 0);
      });
    } catch (error) {
      failure = { error };
      rejectCommit(shared);
      throw error;
    }
  };
  const service = () => {
    if (Atomics.load(shared, 0) === REQUESTED) {
      try {
        authorize();
      } catch {
        // Rejection belongs to reclamation; its queued request propagates the error.
      }
    }
  };
  if (typeof database !== "string") {
    return await withSqliteWriteAdmissionService(database, service, () => run(authorize));
  }
  // The execution owner's admitted native location does not require a host connection.
  const release = retainSqliteWriteAdmissionService([database], service);
  try {
    return await run(authorize);
  } finally {
    release();
  }
}

function rejectCommit(shared: Int32Array): void {
  Atomics.compareExchange(shared, 0, WAITING, REJECTED);
  Atomics.compareExchange(shared, 0, REQUESTED, REJECTED);
  Atomics.notify(shared, 0);
}

/** Revoke a pending request before a synchronous native close can wait on its writer lock. */
export function revokeSqliteReclamationCommit(buffer: SharedArrayBuffer): void {
  rejectCommit(new Int32Array(buffer));
}

/** Called by the Worker while its deletion transaction still owns the writer lock. */
export function waitForSqliteReclamationCommit(
  buffer: SharedArrayBuffer,
  request: () => void,
): void {
  const shared = new Int32Array(buffer);
  if (Atomics.compareExchange(shared, 0, WAITING, REQUESTED) !== WAITING) {
    throw new SqliteReclamationRequestRefusedError("SQLite session reclamation commit was revoked");
  }
  request();
  Atomics.wait(shared, 0, REQUESTED, COMMIT_DECISION_TIMEOUT_MS);
  if (Atomics.load(shared, 0) !== COMMITTING) {
    rejectCommit(shared);
    throw new SqliteReclamationRequestRefusedError(
      "SQLite session reclamation commit was not authorized",
    );
  }
}

/** Publish only after the transaction ended or its connection successfully closed. */
export function markSqliteReclamationSettled(buffer: SharedArrayBuffer | undefined): void {
  if (buffer) {
    const shared = new Int32Array(buffer);
    Atomics.store(shared, 0, SETTLED);
    Atomics.notify(shared, 0);
  }
}
