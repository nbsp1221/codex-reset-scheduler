import type { ArmDependencies } from "./arm-service.js";
import type {
  ChatgptAccount,
  InstallState,
  ResetPlan,
} from "../domain/types.js";
import { accountFingerprint } from "../codex/account.js";
import { SafetyError } from "../domain/errors.js";

export function replacementError() {
  return new SafetyError(
    "Replacement requires the same account, exact idle plan and unchanged credit. Review status before retrying.",
    "replacement_changed",
  );
}

export function replacementFor(
  state: InstallState | null,
  id: string,
  account: ChatgptAccount,
  dependencies: ArmDependencies,
): ResetPlan {
  const matches = state?.plans.filter((plan) => plan.planId === id);
  const plan = matches?.[0];
  if (
    !state ||
    !plan ||
    matches.length !== 1 ||
    plan.status !== "armed" ||
    plan.attempt ||
    plan.accountFingerprint !==
      accountFingerprint(account, state.accountSalt) ||
    plan.codexHome !== dependencies.codexHome ||
    plan.scheduler.platform !== dependencies.paths.platform
  )
    throw replacementError();
  return plan;
}

export function verifyOriginal(state: InstallState, original: ResetPlan) {
  const current = state.plans.find((plan) => plan.planId === original.planId);
  if (
    current?.status !== "armed" ||
    current.attempt ||
    current.updatedAt !== original.updatedAt ||
    current.creditId !== original.creditId ||
    current.accountFingerprint !== original.accountFingerprint ||
    current.grantedAt !== original.grantedAt ||
    current.expiresAt !== original.expiresAt ||
    current.notBefore !== original.notBefore
  )
    throw replacementError();
}

export function pendingReplacement(plan: ResetPlan): ResetPlan {
  return { ...plan, status: "paused", terminalReason: "replacement_pending" };
}

// OS installation can trigger a worker immediately. The pending plan cannot
// send until registration succeeds and both state transitions commit together.
export async function activateReplacement(
  dependencies: ArmDependencies,
  original: ResetPlan,
  next: ResetPlan,
) {
  await dependencies.store.withLock(async (locked) => {
    const state = locked.get();
    verifyOriginal(state, original);
    const pending = state.plans.find((plan) => plan.planId === next.planId);
    const now = dependencies.now();
    if (
      pending?.status !== "paused" ||
      pending.terminalReason !== "replacement_pending" ||
      pending.attempt ||
      !pending.scheduler.triggerTimesUtc.some(
        (time) => Date.parse(time) > now.getTime(),
      )
    )
      throw replacementError();
    const updatedAt = now.toISOString();
    const plans = state.plans.map((plan): ResetPlan => {
      if (plan === pending) return { ...next, updatedAt };
      if (plan.planId === original.planId)
        return {
          ...plan,
          status: "disarmed",
          terminalReason: "replaced",
          updatedAt,
        };
      return plan;
    });
    await locked.save({ ...state, revision: state.revision + 1, plans });
  });
}
