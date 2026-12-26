import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { delimiter, dirname, join, isAbsolute } from "node:path";

import { accountFingerprint } from "../codex/account.js";
import { connectLiveCodex } from "../codex/live.js";
import type { ChatgptAccount, RateLimitsSnapshot } from "../domain/types.js";
import { SafetyError } from "../domain/errors.js";
import {
  buildTriggerPlan,
  creditSelector,
  eligibleCredits,
  selectTargets,
  uniqueTarget,
} from "../domain/policy.js";
import {
  activateReplacement,
  pendingReplacement,
  replacementError,
  replacementFor,
  verifyOriginal,
} from "./replacement.js";
import type { InstallState, ResetCredit, ResetPlan } from "../domain/types.js";
import { reservesCredit } from "../domain/state-machine.js";
import { isStandaloneEntry } from "../platform/executables.js";
import { recordEvent } from "../persistence/audit-log.js";
import {
  defaultCodexHome,
  managedPaths,
  type ManagedPaths,
} from "../persistence/paths.js";
import { StateStore } from "../persistence/state-store.js";
import {
  installRuntimeSnapshot,
  type RuntimeSnapshot,
} from "../runtime/installer.js";
import { schedulerAdapter } from "../scheduler/index.js";
import type {
  ExecSpec,
  SchedulerAdapter,
  SchedulerPreview,
} from "../scheduler/types.js";

export type ArmOptions = Readonly<{
  selector?: string;
  replace?: string;
  all: boolean;
  beforeSeconds: number;
  dryRun: boolean;
}>;

export type ArmResult = Readonly<{
  dryRun: boolean;
  plans: readonly Readonly<{
    planId: string;
    selector: string;
    expiresAt: string;
    triggerTimes: readonly string[];
    scheduler: string;
    binding: "standalone" | "pinned";
  }>[];
  previews: readonly SchedulerPreview[];
  warnings: readonly string[];
}>;

export type ArmDependencies = Readonly<{
  paths: ManagedPaths;
  store: StateStore;
  scheduler: SchedulerAdapter;
  connect: () => Promise<ArmLiveCodex>;
  installRuntime: (paths: ManagedPaths) => Promise<RuntimeSnapshot>;
  now: () => Date;
  nodeExecutable: string;
  codexHome: string;
  home: string;
  confirm?: (preview: ArmResult) => Promise<void>;
}>;

export type ArmLiveCodex = Readonly<{
  executable: string;
  target?: string;
  version: string;
  client: Readonly<{
    readAccount(): Promise<ChatgptAccount>;
    readRateLimits(): Promise<RateLimitsSnapshot>;
    close(): Promise<void>;
  }>;
}>;

export function defaultArmDependencies(): ArmDependencies {
  const paths = managedPaths();
  return {
    paths,
    store: new StateStore(paths),
    scheduler: schedulerAdapter(paths),
    connect: connectLiveCodex,
    installRuntime: installRuntimeSnapshot,
    now: () => new Date(),
    nodeExecutable: process.execPath,
    codexHome: defaultCodexHome(),
    home: homedir(),
  };
}

export async function armResets(
  options: ArmOptions,
  dependencies = defaultArmDependencies(),
): Promise<ArmResult> {
  if (
    (options.all && options.selector !== undefined) ||
    (options.replace !== undefined &&
      (options.all || options.selector !== undefined))
  ) {
    throw new SafetyError(
      "Use either --all or --credit, not both.",
      "invalid_arguments",
    );
  }
  if (!isAbsolute(dependencies.codexHome))
    throw new SafetyError(
      "CODEX_HOME must be an absolute path.",
      "invalid_codex_home",
    );
  let live: ArmLiveCodex | undefined = await dependencies.connect();
  try {
    let [account, limits] = await Promise.all([
      live.client.readAccount(),
      live.client.readRateLimits(),
    ]);
    let now = dependencies.now();
    const nowSeconds = Math.floor(now.getTime() / 1_000);
    const replacement =
      options.replace === undefined
        ? undefined
        : replacementFor(
            await dependencies.store.load(),
            options.replace,
            account,
            dependencies,
          );
    const beforeSeconds = replacement
      ? replacement.expiresAt - replacement.notBefore
      : options.beforeSeconds;
    const selection = replacement?.creditId ?? options.selector;
    let selected = selectTargets(
      limits.resetCredits?.credits ?? null,
      nowSeconds,
      options.all,
      selection,
    );
    if (
      replacement &&
      (selected[0]?.id !== replacement.creditId ||
        selected[0].expiresAt !== replacement.expiresAt ||
        selected[0].grantedAt !== replacement.grantedAt ||
        !limits.resetCredits?.detailsComplete)
    ) {
      throw replacementError();
    }
    const warnings: string[] = [];
    if (replacement) warnings.push(`Replacing plan ${replacement.planId}`);
    if (limits.displayIncomplete || account.planType === "unknown")
      warnings.push("display_fields_unavailable");
    if (!limits.resetCredits?.detailsComplete)
      warnings.push("incomplete_credit_details");
    if (options.dryRun || dependencies.confirm !== undefined) {
      accountFingerprint(account, "preview");
      checkReservations(
        (await dependencies.store.load())?.plans ?? [],
        selected,
        replacement,
      );
      const syntheticRuntime: RuntimeSnapshot = {
        version: "current",
        sha256: "dry-run",
        directory: join(
          dependencies.paths.runtimeDirectory,
          "<version>-<sha256>",
        ),
        entrypoint: join(
          dependencies.paths.runtimeDirectory,
          "<version>-<sha256>",
          "cli.js",
        ),
      };
      const previewLive = live;
      const plans = selected.map((credit) =>
        makePlan({
          credit,
          accountFingerprint: "dry-run",
          runtime: syntheticRuntime,
          live: previewLive,
          now,
          beforeSeconds,
          dependencies,
        }),
      );
      const preview = result(
        true,
        plans,
        plans.map((plan) =>
          dependencies.scheduler.preview(
            plan,
            action(plan, syntheticRuntime, dependencies),
          ),
        ),
        warnings,
      );
      if (options.dryRun) return preview;

      // Keep approval private to this invocation; never resolve selectors again.
      const approved = selected.map((credit) => ({ ...credit }));
      const salt = randomUUID();
      const approvedAccount = accountFingerprint(account, salt);
      const approvedExecutable = live.executable;
      const approvedVersion = live.version;
      const approvedTarget = live.target;
      const approvedNode = dependencies.nodeExecutable;
      const approvedCodexHome = dependencies.codexHome;
      await dependencies.confirm?.(preview);

      const previous = live;
      live = undefined;
      await previous.client.close();
      live = await dependencies.connect();
      [account, limits] = await Promise.all([
        live.client.readAccount(),
        live.client.readRateLimits(),
      ]);
      now = dependencies.now();
      if (
        accountFingerprint(account, salt) !== approvedAccount ||
        live.executable !== approvedExecutable ||
        live.version !== approvedVersion ||
        live.target !== approvedTarget ||
        dependencies.nodeExecutable !== approvedNode ||
        dependencies.codexHome !== approvedCodexHome
      ) {
        throw new SafetyError(
          "The account or runtime changed during confirmation; review and arm again.",
          "approval_context_changed",
        );
      }
      if (limits.resetCredits?.detailsComplete !== true) {
        throw new SafetyError(
          "Complete reset details are required after confirmation; review and arm again.",
          "approval_target_changed",
        );
      }
      const current = eligibleCredits(
        limits.resetCredits.credits,
        Math.floor(now.getTime() / 1_000),
      );
      selected = approved.map((credit) => {
        uniqueTarget(limits.resetCredits?.credits ?? [], credit.id);
        const match = current.find((item) => item.id === credit.id);
        if (
          match?.grantedAt !== credit.grantedAt ||
          match.expiresAt !== credit.expiresAt ||
          credit.expiresAt === null
        ) {
          throw new SafetyError(
            "An approved reset changed or is unavailable; review and arm again.",
            "approval_target_changed",
          );
        }
        // Recheck scheduler timing after the prompt, before any state writes.
        buildTriggerPlan({
          platform: dependencies.paths.platform,
          expiresAt: credit.expiresAt,
          beforeSeconds,
          nowSeconds: Math.floor(now.getTime() / 1_000),
        });
        return credit;
      });
    }

    const armedLive = live;
    await dependencies.store.initialize();
    // Publication and the first durable reference must share GC's lock.
    const { runtime, plans } = await dependencies.store.withLock(
      async (locked) => {
        const state = locked.get();
        if (replacement) verifyOriginal(state, replacement);
        checkReservations(state.plans, selected, replacement);
        const fingerprint = accountFingerprint(account, state.accountSalt);
        const runtime = await dependencies.installRuntime(dependencies.paths);
        now = dependencies.now();
        const plans = selected.map((credit) =>
          makePlan({
            credit,
            accountFingerprint: fingerprint,
            runtime,
            live: armedLive,
            now,
            beforeSeconds,
            dependencies,
          }),
        );
        for (const plan of plans) checkRemaining(plan, dependencies.now());
        await locked.save({
          ...state,
          revision: state.revision + 1,
          plans: [
            ...state.plans,
            ...plans.map((plan) =>
              replacement ? pendingReplacement(plan) : plan,
            ),
          ],
        });
        return { runtime, plans };
      },
    );

    return await registerPlans(
      dependencies,
      plans,
      runtime,
      warnings,
      replacement,
    );
  } finally {
    await live?.client.close();
  }
}

async function registerPlans(
  dependencies: ArmDependencies,
  plans: readonly ResetPlan[],
  runtime: RuntimeSnapshot,
  warnings: string[],
  replacement?: ResetPlan,
): Promise<ArmResult> {
  const installed: ResetPlan[] = [];
  const failed: RegistrationFailure[] = [];
  for (const plan of plans) {
    try {
      checkRemaining(plan, dependencies.now());
      await dependencies.scheduler.install(
        plan,
        action(plan, runtime, dependencies),
      );
      if (replacement) {
        await activateReplacement(dependencies, replacement, plan);
        if ((await removeRegistration(dependencies, replacement)) !== "removed")
          warnings.push(`cleanup_required ${replacement.planId}`);
      }
    } catch (error) {
      const cleanup = await recoverRegistration(dependencies, plan);
      failed.push({
        planId: plan.planId,
        selector: plan.creditSelector,
        reason:
          error instanceof SafetyError
            ? error.code
            : "scheduler_install_failed",
        cleanup,
      });
      continue;
    }
    // A worker may already hold the write lock. Only observe after registration.
    const snapshot = await dependencies.store.load().catch(() => null);
    const current = snapshot?.plans.find((item) => item.planId === plan.planId);
    if (!current || current.status === "disarmed") {
      const cleanup = current
        ? await removeRegistration(dependencies, plan)
        : "unverified";
      failed.push({
        planId: plan.planId,
        selector: plan.creditSelector,
        reason: current
          ? "plan_changed_during_install"
          : "registration_unverified",
        cleanup,
      });
      continue;
    }
    installed.push(plan);
    const logged = await recordEvent(dependencies.paths.auditLog, {
      timestamp: dependencies.now().toISOString(),
      event: "plan-armed",
      planId: plan.planId,
      planSelector: plan.creditSelector,
      status: current.status,
    });
    if (!logged) warnings.push(`audit_write_failed ${plan.planId}`);
  }
  const report = result(
    false,
    installed,
    installed.map((plan) =>
      dependencies.scheduler.preview(plan, action(plan, runtime, dependencies)),
    ),
    warnings,
  );
  if (failed.length) throw new RegistrationError(report, failed);
  return report;
}
function makePlan(options: {
  credit: ResetCredit;
  accountFingerprint: string;
  runtime: RuntimeSnapshot;
  live: ArmLiveCodex;
  now: Date;
  beforeSeconds: number;
  dependencies: ArmDependencies;
}): ResetPlan {
  const expiresAt = options.credit.expiresAt;
  if (expiresAt === null)
    throw new SafetyError(
      "A reset without expiry cannot be armed.",
      "missing_expiry",
    );
  const trigger = buildTriggerPlan({
    platform: options.dependencies.paths.platform,
    expiresAt,
    beforeSeconds: options.beforeSeconds,
    nowSeconds: Math.floor(options.now.getTime() / 1_000),
  });
  const planId = randomUUID();
  const { triggerTimes } = trigger;
  return {
    planId,
    status: "armed",
    creditId: options.credit.id,
    creditSelector: creditSelector(options.credit.id),
    resetType: "codexRateLimits",
    grantedAt: options.credit.grantedAt,
    expiresAt,
    notBefore: trigger.notBefore,
    accountFingerprint: options.accountFingerprint,
    runtimeVersion: options.runtime.version,
    runtimeSha256: options.runtime.sha256,
    codexExecutable: options.live.executable,
    codexVersionAtArm: options.live.version,
    codexHome: options.dependencies.codexHome,
    attempt: null,
    scheduler: {
      platform: options.dependencies.paths.platform,
      artifactId: planId,
      triggerTimesUtc: triggerTimes.map((time) =>
        new Date(time * 1_000).toISOString(),
      ),
    },
    terminalReason: null,
    createdAt: options.now.toISOString(),
    updatedAt: options.now.toISOString(),
  };
}

function action(
  plan: ResetPlan,
  runtime: RuntimeSnapshot,
  dependencies: ArmDependencies,
): ExecSpec {
  return {
    command: dependencies.nodeExecutable,
    arguments: [runtime.entrypoint, "__worker", "--plan", plan.planId],
    environment: {
      HOME: dependencies.home,
      CODEX_HOME: dependencies.codexHome,
      // Native managers need not inherit the shell's XDG environment. Bind the
      // worker to the exact managed locations selected when this plan was made.
      ...(dependencies.paths.platform === "systemd"
        ? {
            XDG_STATE_HOME: dirname(dependencies.paths.stateDirectory),
            XDG_CONFIG_HOME: dirname(
              dirname(dependencies.paths.schedulerDirectory),
            ),
          }
        : {}),
      PATH: minimalSchedulerPath(
        dependencies.nodeExecutable,
        plan.codexExecutable,
      ),
    },
    stateDirectory: dependencies.paths.stateDirectory,
    codexHome: dependencies.codexHome,
    stdoutPath: join(
      dependencies.paths.logDirectory,
      `${plan.planId}.stdout.log`,
    ),
    stderrPath: join(
      dependencies.paths.logDirectory,
      `${plan.planId}.stderr.log`,
    ),
  };
}

function minimalSchedulerPath(
  nodeExecutable: string,
  codexExecutable: string,
): string {
  const directories = [dirname(nodeExecutable), dirname(codexExecutable)];
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    directories.push(join(systemRoot, "System32"), systemRoot);
  } else directories.push("/usr/local/bin", "/usr/bin", "/bin");
  return [...new Set(directories)].join(delimiter);
}

function result(
  dryRun: boolean,
  plans: readonly ResetPlan[],
  previews: readonly SchedulerPreview[],
  warnings: readonly string[],
): ArmResult {
  return {
    dryRun,
    warnings,
    plans: plans.map((plan) => ({
      planId: plan.planId,
      selector: plan.creditSelector,
      expiresAt: new Date(plan.expiresAt * 1_000).toISOString(),
      triggerTimes: plan.scheduler.triggerTimesUtc,
      scheduler: plan.scheduler.platform,
      binding: isStandaloneEntry(plan.codexExecutable)
        ? "standalone"
        : "pinned",
    })),
    previews,
  };
}

type RegistrationFailure = {
  planId: string;
  selector: string;
  reason: string;
  cleanup: string;
};

export class RegistrationError extends SafetyError {
  constructor(
    readonly registered: ArmResult,
    readonly failed: readonly RegistrationFailure[],
  ) {
    super(
      "One or more schedule registrations failed. Check status before retrying.",
      "registration_failed",
    );
  }
}

export function checkReservations(
  existing: readonly ResetPlan[],
  selected: readonly ResetCredit[],
  replacement?: ResetPlan,
): void {
  const reserved = new Set(
    existing
      .filter((p) => p.planId !== replacement?.planId && reservesCredit(p))
      .map((plan) => plan.creditId),
  );
  if (selected.some((credit) => reserved.has(credit.id)))
    throw new SafetyError(
      "A selected reset already has an active plan or a retained attempt.",
      "already_armed",
    );
}

function checkRemaining(plan: ResetPlan, now: Date): void {
  if (
    !plan.scheduler.triggerTimesUtc.some(
      (time) => Date.parse(time) > now.getTime(),
    )
  )
    throw new SafetyError("No future trigger remains.", "no_safe_trigger");
}

async function removeRegistration(
  dependencies: ArmDependencies,
  plan: ResetPlan,
): Promise<string> {
  try {
    await dependencies.scheduler.remove(plan);
    return "removed";
  } catch {
    return "cleanup_required";
  }
}

async function recoverRegistration(
  dependencies: ArmDependencies,
  plan: ResetPlan,
): Promise<string> {
  // Stop idle work before removal. Never take away a retained attempt's triggers.
  try {
    const removable = await dependencies.store.withLock(async (locked) => {
      const state = locked.get();
      const current = state.plans.find((item) => item.planId === plan.planId);
      if (
        !current ||
        current.attempt ||
        ["attempting", "settling"].includes(current.status)
      )
        return false;
      const pending =
        current.status === "paused" &&
        current.terminalReason === "replacement_pending";
      if (current.status === "armed" || pending) {
        const next: InstallState = {
          ...state,
          revision: state.revision + 1,
          plans: state.plans.map((item) =>
            item === current
              ? {
                  ...item,
                  status: pending ? "disarmed" : "paused",
                  terminalReason: "scheduler_install_failed",
                  updatedAt: dependencies.now().toISOString(),
                }
              : item,
          ),
        };
        await locked.save(next);
      }
      return true;
    });
    return removable
      ? await removeRegistration(dependencies, plan)
      : "preserved";
  } catch {
    return "unverified";
  }
}
