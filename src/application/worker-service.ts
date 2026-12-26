import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { uniqueTarget } from "../domain/policy.js";
import { scheduledExecutable } from "../platform/executables.js";
import { accountFingerprint } from "../codex/account.js";
import { AppServerClient } from "../codex/app-server-client.js";
import type {
  ConsumeOutcome,
  InstallState,
  RateLimitsSnapshot,
  ResetPlan,
} from "../domain/types.js";
import {
  applyConsumeOutcome,
  isTerminal,
  beginAttempt,
  expirePlan,
  recordAttemptSent,
  reconcileSettling,
} from "../domain/state-machine.js";
import { SafetyError } from "../domain/errors.js";
import { recordEvent, type AuditEvent } from "../persistence/audit-log.js";
import { managedPaths, type ManagedPaths } from "../persistence/paths.js";
import { StateStore, type LockedState } from "../persistence/state-store.js";
import { hashDirectory } from "../runtime/installer.js";

export type WorkerClient = Readonly<{
  readAccount: AppServerClient["readAccount"];
  readRateLimits: AppServerClient["readRateLimits"];
  consumeExactCredit: AppServerClient["consumeExactCredit"];
  close: AppServerClient["close"];
}>;

export type WorkerDependencies = Readonly<{
  paths: ManagedPaths;
  store: StateStore;
  connect: (plan: ResetPlan) => Promise<WorkerClient>;
  runtimeHash: () => Promise<string>;
  now: () => Date;
}>;

export type WorkerResult = Readonly<{
  planId: string;
  selector: string;
  status: string;
  event: string;
}>;

// Count process startup, lock contention and hashing against the native 45s limit.
const requestDeadline = Date.now() + 41_000 - Math.ceil(performance.now());

function defaults(): WorkerDependencies {
  const paths = managedPaths();
  return {
    paths,
    store: new StateStore(paths),
    connect: async (plan) =>
      AppServerClient.connect({
        executable: await scheduledExecutable(plan.codexExecutable),
        arguments: ["app-server", "--stdio"],
        environment: { ...process.env, CODEX_HOME: plan.codexHome },
        deadlineAtEpochMilliseconds: requestDeadline,
      }),
    runtimeHash: () =>
      hashDirectory(dirname(dirname(fileURLToPath(import.meta.url)))),
    now: () => new Date(),
  };
}

export async function runWorker(
  planId: string,
  dependencies = defaults(),
): Promise<WorkerResult> {
  try {
    return await dependencies.store.withLock(
      (locked) => executePlan(planId, dependencies, locked),
      false,
      15_000,
    );
  } catch (error) {
    if (error instanceof SafetyError && error.code === "state_locked") {
      const state = await dependencies.store.load().catch(() => null);
      const plan = state?.plans.find((p) => p.planId === planId);
      if (plan)
        await audit(
          dependencies,
          plan,
          "worker-failed",
          undefined,
          "state_locked",
        );
    }
    throw error;
  }
}

async function executePlan(
  planId: string,
  dependencies: WorkerDependencies,
  locked: LockedState,
): Promise<WorkerResult> {
  const state = locked.get();
  let plan = findPlan(state, planId);
  const now = dependencies.now();
  const nowSeconds = Math.floor(now.getTime() / 1_000);
  if (isTerminal(plan) || plan.status === "paused") {
    return result(plan, "terminal-noop");
  }
  if (nowSeconds >= plan.expiresAt && plan.status !== "settling") {
    const expired = expirePlan(plan, now);
    if (expired !== plan) plan = await savePlan(locked, plan, expired);
    return result(
      plan,
      plan.status === "expired" ? "expired-noop" : "expired-attempt-unresolved",
    );
  }
  if (plan.status !== "settling" && nowSeconds < plan.notBefore)
    return result(plan, "too-early-noop");
  if (plan.scheduler.platform !== dependencies.paths.platform) {
    plan = await savePlan(locked, plan, {
      ...plan,
      status: "paused",
      terminalReason: "scheduler_platform_mismatch",
      updatedAt: now.toISOString(),
    });
    return result(plan, "scheduler-platform-mismatch");
  }
  let phase = "runtime_check_failed";
  let client: WorkerClient | undefined;
  try {
    if ((await dependencies.runtimeHash()) !== plan.runtimeSha256) {
      plan = await savePlan(locked, plan, {
        ...plan,
        status: "paused",
        terminalReason: "runtime_hash_mismatch",
        updatedAt: now.toISOString(),
      });
      return result(plan, "runtime-mismatch");
    }

    phase = "codex_start_failed";
    client = await dependencies.connect(plan);
    phase = "account_read_failed";
    const account = await client.readAccount();
    if (
      accountFingerprint(account, state.accountSalt) !== plan.accountFingerprint
    ) {
      plan = await savePlan(locked, plan, {
        ...plan,
        status: "paused",
        terminalReason: "account_changed",
        updatedAt: now.toISOString(),
      });
      return result(plan, "account-mismatch");
    }

    if (plan.status === "settling") {
      phase = "followup_failed";
      const snapshot = await client.readRateLimits();
      const reconciled = reconcileAfterSnapshot(plan, snapshot, now);
      if (reconciled !== plan) {
        plan = await savePlan(locked, plan, reconciled);
        await audit(dependencies, plan, "settled");
      }
      return result(plan, "settling-reconciled");
    }

    phase = "preflight_failed";

    if (plan.status === "armed") {
      const snapshot = await client.readRateLimits();
      const target = exactTarget(snapshot, plan);
      if (target === "incomplete") {
        await audit(
          dependencies,
          plan,
          "check-deferred",
          undefined,
          "details_incomplete",
        );
        return result(plan, "details-incomplete-noop");
      }
      if (target === null) {
        plan = await savePlan(locked, plan, {
          ...plan,
          status: "unavailable",
          terminalReason: "target_unavailable",
          updatedAt: now.toISOString(),
        });
        return result(plan, "target-unavailable");
      }
      if (
        target.status !== "available" ||
        target.resetType !== "codexRateLimits" ||
        target.expiresAt !== plan.expiresAt
      ) {
        plan = await savePlan(locked, plan, {
          ...plan,
          status: "paused",
          terminalReason: "target_mismatch",
          updatedAt: now.toISOString(),
        });
        return result(plan, "target-mismatch");
      }
      phase = "persist_failed";
      const attemptTime = dependencies.now();
      if (Math.floor(attemptTime.getTime() / 1_000) >= plan.expiresAt) {
        const expired = expirePlan(plan, attemptTime);
        if (expired !== plan) plan = await savePlan(locked, plan, expired);
        return result(
          plan,
          plan.status === "expired"
            ? "expired-before-attempt"
            : "expired-attempt-unresolved",
        );
      }
      if (Math.floor(attemptTime.getTime() / 1_000) < plan.notBefore)
        return result(plan, "too-early-noop");
      const attempting = beginAttempt(plan, attemptTime);
      plan = await savePlan(locked, plan, attempting);
    }

    const attempt = plan.attempt;
    if (plan.status !== "attempting" || attempt === null)
      return result(plan, "state-noop");
    // Record each prepared delivery before IO, including retries of a retained
    // UUID. A crash or the final time gate can still prevent the actual send.
    phase = "persist_failed";
    const retryTime = dependencies.now();
    if (Math.floor(retryTime.getTime() / 1_000) < plan.notBefore)
      return result(plan, "too-early-noop");
    plan = await savePlan(locked, plan, recordAttemptSent(plan, retryTime));
    const sendTime = dependencies.now();
    if (Math.floor(sendTime.getTime() / 1_000) < plan.notBefore)
      return result(plan, "too-early-noop");
    if (Math.floor(sendTime.getTime() / 1_000) >= plan.expiresAt) {
      return result(plan, "expired-attempt-unresolved");
    }
    phase = "consume_failed";
    const outcome = await client.consumeExactCredit(
      plan.creditId,
      attempt.idempotencyKey,
    );
    phase = "persist_failed";
    const completedAt = dependencies.now();
    const transitioned = expirePlan(
      applyConsumeOutcome(plan, outcome, completedAt),
      completedAt,
    );
    plan = await savePlan(locked, plan, transitioned);
    phase = "followup_failed";
    const recorded = await audit(dependencies, plan, "consume-result", outcome);
    const after = await client.readRateLimits();
    if (plan.status !== "expired") {
      plan = await reconcileOutcome(
        locked,
        plan,
        outcome,
        after,
        dependencies.now(),
      );
    }
    if (plan.status === "succeeded") await audit(dependencies, plan, "settled");
    return result(
      plan,
      recorded ? "consume-result" : "consume-result-audit-failed",
    );
  } catch (error) {
    if (phase === "consume_failed") {
      await audit(dependencies, plan, "consume-ambiguous", undefined, phase);
    } else {
      const missing =
        phase === "codex_start_failed" &&
        (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
      await audit(
        dependencies,
        plan,
        "worker-failed",
        undefined,
        missing ? "codex_missing" : phase,
      );
    }
    throw error;
  } finally {
    await client?.close();
  }
}

async function reconcileOutcome(
  locked: LockedState,
  plan: ResetPlan,
  outcome: ConsumeOutcome,
  snapshot: RateLimitsSnapshot,
  now: Date,
): Promise<ResetPlan> {
  if (outcome === "reset" || outcome === "alreadyRedeemed") {
    const reconciled = reconcileAfterSnapshot(plan, snapshot, now);
    return reconciled === plan ? plan : savePlan(locked, plan, reconciled);
  }
  const target = exactTarget(snapshot, plan);
  if (outcome === "nothingToReset") {
    if (target === null) {
      return savePlan(locked, plan, {
        ...plan,
        status: "unavailable",
        terminalReason: "target_unavailable_after_deferral",
        updatedAt: now.toISOString(),
      });
    }
    return plan;
  }
  if (target !== null && target !== "incomplete") {
    return savePlan(locked, plan, {
      ...plan,
      status: "paused",
      terminalReason: "backend_no_credit_contradiction",
      updatedAt: now.toISOString(),
    });
  }
  return plan;
}

function reconcileAfterSnapshot(
  plan: ResetPlan,
  snapshot: RateLimitsSnapshot,
  now: Date,
): ResetPlan {
  const target = exactTarget(snapshot, plan);
  if (target === "incomplete" || target !== null) return plan;
  return reconcileSettling(plan, false, now);
}

function exactTarget(
  snapshot: RateLimitsSnapshot,
  plan: ResetPlan,
): ResetCreditLike | null | "incomplete" {
  const summary = snapshot.resetCredits;
  if (summary?.credits === null || summary === null) return "incomplete";
  const target = uniqueTarget(summary.credits, plan.creditId);
  if (target !== undefined) return target;
  return summary.detailsComplete ? null : "incomplete";
}

type ResetCreditLike = NonNullable<
  NonNullable<RateLimitsSnapshot["resetCredits"]>["credits"]
>[number];

async function savePlan(
  locked: LockedState,
  previous: ResetPlan,
  next: ResetPlan,
): Promise<ResetPlan> {
  const state = locked.get();
  const plans = state.plans.map((plan) =>
    plan.planId === previous.planId ? next : plan,
  );
  await locked.save({ ...state, revision: state.revision + 1, plans });
  return next;
}

function findPlan(state: InstallState, planId: string): ResetPlan {
  const matches = state.plans.filter((plan) => plan.planId === planId);
  if (matches.length !== 1)
    throw new SafetyError("Exact plan ID was not found.", "invalid_plan");
  const match = matches.at(0);
  if (match === undefined)
    throw new SafetyError("Exact plan ID was not found.", "invalid_plan");
  return match;
}

function result(plan: ResetPlan, event: string): WorkerResult {
  return {
    planId: plan.planId,
    selector: plan.creditSelector,
    status: plan.status,
    event,
  };
}

async function audit(
  dependencies: WorkerDependencies,
  plan: ResetPlan,
  event: AuditEvent["event"],
  outcome?: ConsumeOutcome,
  errorCode?: string,
): Promise<boolean> {
  return recordEvent(dependencies.paths.auditLog, {
    planId: plan.planId,
    timestamp: dependencies.now().toISOString(),
    event,
    planSelector: plan.creditSelector,
    status: plan.status,
    ...(outcome === undefined ? {} : { outcome }),
    ...(errorCode === undefined ? {} : { errorCode }),
  });
}
