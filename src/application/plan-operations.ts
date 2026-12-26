import { constants } from "node:fs";
import { access, lstat, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { SafetyError } from "../domain/errors.js";
import {
  isStandaloneEntry,
  scheduledExecutable,
} from "../platform/executables.js";
import { AppServerClient } from "../codex/app-server-client.js";
import { accountFingerprint } from "../codex/account.js";
import { disarmPlan, isTerminal } from "../domain/state-machine.js";
import type { InstallState, ResetPlan } from "../domain/types.js";
import { managedPaths, type ManagedPaths } from "../persistence/paths.js";
import { StateStore } from "../persistence/state-store.js";
import {
  decodeAuditEvent,
  planLog,
  type AuditEvent,
} from "../persistence/audit-log.js";
import { schedulerAdapter } from "../scheduler/index.js";
import type { SchedulerAdapter } from "../scheduler/types.js";

export type OperationsDependencies = Readonly<{
  paths: ManagedPaths;
  store: StateStore;
  scheduler: SchedulerAdapter;
  now: () => Date;
  removeRuntime?: (directory: string) => Promise<void>;
}>;

function defaults(): OperationsDependencies {
  const paths = managedPaths();
  return {
    paths,
    store: new StateStore(paths),
    scheduler: schedulerAdapter(paths),
    now: () => new Date(),
  };
}

export async function planStatus(
  selector?: string,
  dependencies = defaults(),
  refresh = false,
) {
  const state = await dependencies.store.load();
  if (state === null) {
    if (refresh) throw new SafetyError("No plan to refresh.", "invalid_plan");
    return { initialized: false, plans: [] };
  }
  const selected =
    selector === undefined ? state.plans : selectOne(state.plans, selector);
  if (
    refresh &&
    (selected.length !== 1 || !selector || selected[0]?.status !== "settling")
  )
    throw new SafetyError(
      "Only a selected settling plan can be refreshed.",
      "invalid_plan",
    );
  const history = await loadEvents(dependencies.paths.auditLog).catch(
    () => null,
  );
  const plans = await Promise.all(
    selected.map(async (plan) => {
      const scheduler = await dependencies.scheduler
        .inspect(plan)
        .catch(() => null);
      const remaining = plan.scheduler.triggerTimesUtc.filter(
        (time) => Date.parse(time) > dependencies.now().getTime(),
      );
      const issues: string[] = [];
      if (!isTerminal(plan)) {
        if (!scheduler || scheduler.unknown) issues.push("scheduler_unknown");
        else if (!scheduler.installed) issues.push("scheduler_missing");
        else if (!scheduler.enabled || scheduler.active === false)
          issues.push("scheduler_inactive");
        if (!remaining.length) issues.push("no_future_trigger");
        if (plan.status === "paused") issues.push("paused");
        if (plan.scheduler.platform !== dependencies.paths.platform)
          issues.push("platform_mismatch");
        if (!scheduler?.node) issues.push("node_unverified");
        else if (!(await readable(scheduler.node, constants.X_OK)))
          issues.push("node_missing");
        const runtime = join(
          dependencies.paths.runtimeDirectory,
          `${plan.runtimeVersion}-${plan.runtimeSha256}`,
          "cli.js",
        );
        if (!(await readable(runtime, constants.R_OK)))
          issues.push("worker_missing");
        try {
          await scheduledExecutable(plan.codexExecutable);
        } catch (error) {
          issues.push(
            (error as NodeJS.ErrnoException).code === "ENOENT"
              ? "codex_missing"
              : "codex_invalid",
          );
        }
      }
      const latestFailure = history?.events.findLast(
        (event) => event.planId === plan.planId && event.errorCode,
      );
      const confirmation = refresh
        ? await checkRetirement(plan, state.accountSalt)
        : undefined;
      return {
        planId: plan.planId,
        selector: plan.creditSelector,
        status: plan.status,
        expiresAt: new Date(plan.expiresAt * 1_000).toISOString(),
        scheduler,
        issues,
        confirmation,
        nextTrigger: isTerminal(plan) ? null : (remaining[0] ?? null),
        binding: isStandaloneEntry(plan.codexExecutable)
          ? "standalone"
          : "pinned",
        preparedCount: plan.attempt?.tryCount ?? 0,
        latestFailure: latestFailure
          ? { time: latestFailure.timestamp, reason: latestFailure.errorCode }
          : null,
        terminalReason: plan.terminalReason,
      };
    }),
  );
  return {
    initialized: true,
    revision: state.revision,
    plans,
    skippedLogLines: history?.skipped ?? null,
  };
}

async function readable(path: string, mode: number) {
  try {
    await access(path, mode);
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

// A manual confirmation read must never enter the sending worker.
async function checkRetirement(plan: ResetPlan, salt: string) {
  const client = await AppServerClient.connect({
    executable: await scheduledExecutable(plan.codexExecutable),
    arguments: ["app-server", "--stdio"],
    environment: { ...process.env, CODEX_HOME: plan.codexHome },
  });
  try {
    if (
      accountFingerprint(await client.readAccount(), salt) !==
      plan.accountFingerprint
    )
      throw new SafetyError("Scheduled account changed.", "account_changed");
    const summary = (await client.readRateLimits()).resetCredits;
    if (summary?.credits?.some((item) => item.id === plan.creditId))
      return "target_present";
    return summary?.detailsComplete ? "target_retired" : "incomplete";
  } finally {
    await client.close();
  }
}

export async function disarmPlans(
  options: { plan?: string; all: boolean; dryRun: boolean },
  dependencies = defaults(),
): Promise<unknown> {
  if (options.plan !== undefined && options.all) {
    throw new SafetyError(
      "Use either --plan or --all, not both.",
      "invalid_arguments",
    );
  }
  const state = await dependencies.store.load();
  if (state === null)
    throw new SafetyError(
      "codex-reset-scheduler is not initialized.",
      "not_initialized",
    );
  const targets = selectPlans(state.plans, options.plan, options.all);
  if (options.dryRun) {
    for (const plan of targets) disarmPlan(plan, dependencies.now());
    return { dryRun: true, plans: targets.map(sanitizedPlan) };
  }
  const targetIds = new Set(targets.map((plan) => plan.planId));
  const disarmed = await dependencies.store.withLock(async (locked) => {
    const current = locked.get();
    const plans = current.plans.map((plan) =>
      targetIds.has(plan.planId) ? disarmPlan(plan, dependencies.now()) : plan,
    );
    if (plans.some((plan, i) => plan !== current.plans[i]))
      await locked.save({ ...current, revision: current.revision + 1, plans });
    return plans.filter((plan) => targetIds.has(plan.planId));
  });
  await removeSchedules(disarmed, dependencies);
  return { dryRun: false, plans: disarmed.map(sanitizedPlan) };
}

export async function readAuditLog(
  selector?: string,
  dependencies = defaults(),
): Promise<unknown> {
  const state = selector === undefined ? null : await dependencies.store.load();
  if (selector !== undefined && !state)
    throw new SafetyError("Not initialized.", "not_initialized");
  const plan =
    selector === undefined
      ? undefined
      : selectOne(state?.plans ?? [], selector)[0];
  const { events, skipped } = await loadEvents(dependencies.paths.auditLog);
  if (!plan) return { events, skipped };
  const ambiguous = state?.plans.some(
    (other) =>
      other.planId !== plan.planId &&
      other.creditSelector === plan.creditSelector,
  );
  const legacy = events.filter(
    (e) => !e.planId && e.planSelector === plan.creditSelector,
  );
  return {
    events: events.filter((e) =>
      e.planId
        ? e.planId === plan.planId
        : !ambiguous && e.planSelector === plan.creditSelector,
    ),
    unattributed: ambiguous ? legacy : [],
    skipped,
  };
}

async function loadEvents(path: string) {
  const events: AuditEvent[] = [];
  let skipped = 0;
  for (const stream of [path, planLog(path)]) {
    for (const file of [stream + ".1", stream]) {
      for (const line of (await readLogFile(file)).split("\n")) {
        if (!line) continue;
        try {
          events.push(decodeAuditEvent(JSON.parse(line)));
        } catch {
          skipped++;
        }
      }
    }
  }
  events.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  return { events, skipped };
}

async function removeSchedules(
  plans: readonly ResetPlan[],
  dependencies: OperationsDependencies,
) {
  const failed: string[] = [];
  for (const plan of plans) {
    try {
      await dependencies.scheduler.remove(plan);
    } catch {
      failed.push(plan.planId);
    }
  }
  if (failed.length)
    throw new SafetyError(
      `Scheduler cleanup unverified for ${failed.join(", ")}. Retry gc.`,
      "cleanup_required",
    );
}

async function readLogFile(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

export async function garbageCollect(
  dryRun: boolean,
  dependencies = defaults(),
): Promise<unknown> {
  const state = await dependencies.store.load();
  if (state === null)
    return { dryRun, removedSchedulers: [], removedRuntimes: [] };
  const terminal = state.plans.filter(isTerminal);
  if (!dryRun) {
    await removeSchedules(terminal, dependencies);
    for (const plan of terminal) {
      await Promise.all([
        rm(join(dependencies.paths.logDirectory, `${plan.planId}.stdout.log`), {
          force: true,
        }),
        rm(join(dependencies.paths.logDirectory, `${plan.planId}.stderr.log`), {
          force: true,
        }),
      ]);
    }
  }
  // Native scheduler operations stay outside the state lock. Runtime cleanup
  // must instead re-read references under the same lock as arm publication.
  const removedRuntimes = dryRun
    ? await collectRuntimes(state, true, dependencies)
    : await dependencies.store.withLock((locked) =>
        collectRuntimes(locked.get(), false, dependencies),
      );
  return {
    dryRun,
    removedSchedulers: terminal.map((plan) => plan.planId),
    removedRuntimes,
  };
}

async function collectRuntimes(
  state: InstallState,
  dryRun: boolean,
  dependencies: OperationsDependencies,
): Promise<readonly string[]> {
  const activeRuntimeNames = new Set(
    state.plans
      .filter((plan) => !isTerminal(plan))
      .map((plan) => `${plan.runtimeVersion}-${plan.runtimeSha256}`),
  );
  const removedRuntimes = await unreferencedRuntimes(
    dependencies.paths.runtimeDirectory,
    activeRuntimeNames,
  );
  if (!dryRun) {
    for (const runtime of removedRuntimes) {
      const directory = join(dependencies.paths.runtimeDirectory, runtime);
      if (dependencies.removeRuntime)
        await dependencies.removeRuntime(directory);
      else await rm(directory, { recursive: true, force: true });
    }
  }
  return removedRuntimes;
}

async function unreferencedRuntimes(
  directory: string,
  active: ReadonlySet<string>,
): Promise<readonly string[]> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    const candidates: string[] = [];
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        entry.isSymbolicLink() ||
        !/^[A-Za-z0-9._+-]+-[a-f0-9]{64}$/u.test(entry.name) ||
        active.has(entry.name)
      )
        continue;
      const metadata = await lstat(join(directory, entry.name));
      if (metadata.isDirectory() && !metadata.isSymbolicLink())
        candidates.push(entry.name);
    }
    return candidates.toSorted();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function selectPlans(
  plans: readonly ResetPlan[],
  selector: string | undefined,
  all: boolean,
): readonly ResetPlan[] {
  if (all) return plans.filter((plan) => !isTerminal(plan));
  if (selector === undefined) {
    throw new SafetyError("Specify --plan or --all.", "missing_plan_selector");
  }
  return selectOne(plans, selector);
}

function selectOne(
  plans: readonly ResetPlan[],
  selector: string,
): readonly ResetPlan[] {
  const matches = plans.filter(
    (plan) => plan.planId === selector || plan.creditSelector === selector,
  );
  if (matches.length !== 1)
    throw new SafetyError(
      "Plan selector was not found or ambiguous.",
      "invalid_plan",
    );
  return matches;
}

function sanitizedPlan(plan: ResetPlan): unknown {
  return {
    planId: plan.planId,
    selector: plan.creditSelector,
    status: plan.status,
  };
}
