import { ProtocolError } from "../domain/errors.js";
import type {
  ChatgptAccount,
  ConsumeOutcome,
  RateLimitsSnapshot,
  RateLimitWindow,
  ResetCredit,
  ResetCreditsSnapshot,
} from "../domain/types.js";

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ProtocolError(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function integer(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value))
    throw new ProtocolError(`${label} must be an integer.`);
  return Number(value);
}

function nullableInteger(value: unknown, label: string): number | null {
  return value === null ? null : integer(value, label);
}

function nullableString(value: unknown, label: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string")
    throw new ProtocolError(`${label} must be a string or null.`);
  return value;
}

export function decodeAccountResponse(value: unknown): ChatgptAccount {
  const root = record(value, "account/read result");
  const account = record(root.account, "account");
  if (account.type !== "chatgpt") {
    throw new ProtocolError("Reset credits require a ChatGPT Codex account.");
  }
  const email = nullableString(account.email, "account.email");
  return {
    type: "chatgpt",
    email,
    planType:
      typeof account.planType === "string" ? account.planType : "unknown",
  };
}

export function decodeRateLimitsResponse(value: unknown): RateLimitsSnapshot {
  const root = record(value, "account/rateLimits/read result");
  const byLimitId = root.rateLimitsByLimitId;
  let selected: unknown = root.rateLimits;
  if (
    typeof byLimitId === "object" &&
    byLimitId !== null &&
    !Array.isArray(byLimitId)
  ) {
    const codex = (byLimitId as Record<string, unknown>).codex;
    if (codex !== undefined) selected = codex;
  }
  const limits =
    typeof selected === "object" && selected !== null
      ? (selected as Record<string, unknown>)
      : {};
  let displayIncomplete =
    limits.primary === undefined && limits.secondary === undefined;
  function optionalWindow(value: unknown, label: string) {
    try {
      return decodeWindow(value, label);
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      displayIncomplete = true;
      return null;
    }
  }
  return {
    primary: optionalWindow(limits.primary, "primary"),
    secondary: optionalWindow(limits.secondary, "secondary"),
    resetCredits: decodeResetCredits(root.rateLimitResetCredits, () => {
      displayIncomplete = true;
    }),
    ...(displayIncomplete ? { displayIncomplete: true } : {}),
  };
}

function decodeWindow(value: unknown, label: string): RateLimitWindow | null {
  if (value === null || value === undefined) return null;
  const window = record(value, `${label} window`);
  const usedPercent = integer(window.usedPercent, `${label}.usedPercent`);
  if (usedPercent < 0 || usedPercent > 100) {
    throw new ProtocolError(`${label}.usedPercent is outside 0..100.`);
  }
  return {
    usedPercent,
    windowDurationMins: nullableInteger(
      window.windowDurationMins ?? null,
      `${label}.windowDurationMins`,
    ),
    resetsAt: nullableInteger(window.resetsAt ?? null, `${label}.resetsAt`),
  };
}

function decodeResetCredits(
  value: unknown,
  warn: () => void,
): ResetCreditsSnapshot | null {
  if (value === null || value === undefined) return null;
  const summary = record(value, "rateLimitResetCredits");
  const availableCount = integer(
    summary.availableCount,
    "rateLimitResetCredits.availableCount",
  );
  if (availableCount < 0)
    throw new ProtocolError("availableCount must be non-negative.");
  if (summary.credits === null || summary.credits === undefined) {
    return { availableCount, credits: null, detailsComplete: false };
  }
  if (!Array.isArray(summary.credits)) {
    throw new ProtocolError(
      "rateLimitResetCredits.credits must be an array or null.",
    );
  }
  const credits = summary.credits.map((value, index) => {
    const item = record(value, `reset credit ${index}`);
    if (
      [item.title, item.description].some(
        (field) => field != null && typeof field !== "string",
      )
    )
      warn();
    return decodeCredit(item, index);
  });
  if (new Set(credits.map((credit) => credit.id)).size !== credits.length)
    throw new ProtocolError("Duplicate reset credit ID.");
  return {
    availableCount,
    credits,
    detailsComplete: credits.length === availableCount,
  };
}

function decodeCredit(
  item: Record<string, unknown>,
  index: number,
): ResetCredit {
  if (typeof item.id !== "string" || item.id.length === 0) {
    throw new ProtocolError(`reset credit ${index}.id must be non-empty.`);
  }
  const resetTypes = ["codexRateLimits", "unknown"] as const;
  if (!resetTypes.includes(item.resetType as (typeof resetTypes)[number])) {
    throw new ProtocolError(`reset credit ${index}.resetType is unknown.`);
  }
  const statuses = ["available", "redeeming", "redeemed", "unknown"] as const;
  if (!statuses.includes(item.status as (typeof statuses)[number])) {
    throw new ProtocolError(`reset credit ${index}.status is unknown.`);
  }
  return {
    id: item.id,
    resetType: item.resetType as ResetCredit["resetType"],
    status: item.status as ResetCredit["status"],
    grantedAt: integer(item.grantedAt, `reset credit ${index}.grantedAt`),
    expiresAt: nullableInteger(
      item.expiresAt ?? null,
      `reset credit ${index}.expiresAt`,
    ),
    title: typeof item.title === "string" ? item.title : null,
    description: typeof item.description === "string" ? item.description : null,
  };
}

export function decodeConsumeResponse(value: unknown): ConsumeOutcome {
  const root = record(value, "consume result");
  const outcomes = [
    "reset",
    "alreadyRedeemed",
    "nothingToReset",
    "noCredit",
  ] as const;
  if (!outcomes.includes(root.outcome as ConsumeOutcome)) {
    throw new ProtocolError("consume outcome is unknown.");
  }
  return root.outcome as ConsumeOutcome;
}
