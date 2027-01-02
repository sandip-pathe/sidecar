import { createHash } from "node:crypto";
import type {
  IssueItem,
  SettlementIssue,
  SettlementSummary,
  ShiftState,
  WorkerMode,
} from "./types.js";

export type BudgetStopReason =
  | "completed"
  | "queue_empty"
  | "max_hours"
  | "max_cost_usd"
  | "budget_reserve"
  | "provider_quota"
  | "signal_aborted";

export interface BudgetLimits {
  maxHours?: number | undefined;
  maxCostUsd?: number | undefined;
  reserveUsd?: number | undefined;
  workerMode?: WorkerMode | undefined;
}

export function budgetCurrency(workerMode: WorkerMode | undefined): "usd" | "cycles" {
  return workerMode === "tirion" ? "cycles" : "usd";
}

// A reserve below or equal to 1 is treated as a fraction of maxCostUsd;
// larger values are treated as an absolute USD amount to keep unspent.
export function resolveReserveUsd(
  maxCostUsd: number | undefined,
  reserveUsd: number | undefined,
): number {
  if (reserveUsd === undefined || !Number.isFinite(reserveUsd) || reserveUsd <= 0) {
    return 0;
  }
  if (maxCostUsd === undefined) {
    return reserveUsd <= 1 ? 0 : reserveUsd;
  }
  if (reserveUsd <= 1) {
    return maxCostUsd * reserveUsd;
  }
  return Math.min(reserveUsd, maxCostUsd);
}

export function effectiveCostLimit(
  maxCostUsd: number | undefined,
  reserveUsd: number | undefined,
): number | undefined {
  if (maxCostUsd === undefined) {
    return undefined;
  }
  return Math.max(0, maxCostUsd - resolveReserveUsd(maxCostUsd, reserveUsd));
}

export function evaluateBudgetStop(input: {
  elapsedHours: number;
  costUsd: number;
  limits: BudgetLimits;
}): BudgetStopReason | undefined {
  const { maxHours, maxCostUsd, reserveUsd, workerMode } = input.limits;

  if (maxHours !== undefined && input.elapsedHours >= maxHours) {
    return "max_hours";
  }

  // Subscription workers (tirion CLI) are capped by cycles/issues, not USD.
  if (workerMode !== "tirion" && maxCostUsd !== undefined) {
    const reserve = resolveReserveUsd(maxCostUsd, reserveUsd);
    const limit = Math.max(0, maxCostUsd - reserve);
    if (input.costUsd >= limit) {
      return reserve > 0 && input.costUsd < maxCostUsd
        ? "budget_reserve"
        : "max_cost_usd";
    }
  }

  return undefined;
}

export function remainingBudgetFraction(input: {
  elapsedHours: number;
  costUsd: number;
  limits: BudgetLimits;
}): number {
  const fractions: number[] = [];
  if (input.limits.maxHours !== undefined && input.limits.maxHours > 0) {
    fractions.push(1 - input.elapsedHours / input.limits.maxHours);
  }
  if (
    input.limits.workerMode !== "tirion" &&
    input.limits.maxCostUsd !== undefined &&
    input.limits.maxCostUsd > 0
  ) {
    const limit = effectiveCostLimit(
      input.limits.maxCostUsd,
      input.limits.reserveUsd,
    );
    if (limit !== undefined && limit > 0) {
      fractions.push(1 - input.costUsd / limit);
    }
  }
  if (fractions.length === 0) {
    return 1;
  }
  return Math.min(...fractions);
}

const CATEGORY_COST_WEIGHT: Record<IssueItem["category"], number> = {
  slop: 1,
  lint: 1,
  security: 2,
  "dead-code": 2,
  typecheck: 3,
  test: 4,
};

// When the remaining budget is tight, schedule cheaper issues first so a
// deadline-aware run cuts scope instead of running out mid-expensive-fix.
export function orderIssuesByBudget(
  issues: readonly IssueItem[],
  remainingFraction: number,
): IssueItem[] {
  if (remainingFraction > 0.25) {
    return [...issues];
  }
  return [...issues].sort((left, right) => {
    const weight =
      CATEGORY_COST_WEIGHT[left.category] - CATEGORY_COST_WEIGHT[right.category];
    if (weight !== 0) {
      return weight;
    }
    const fileOrder = left.filePath.localeCompare(right.filePath);
    if (fileOrder !== 0) {
      return fileOrder;
    }
    if (left.line !== right.line) {
      return left.line - right.line;
    }
    return left.ruleId.localeCompare(right.ruleId);
  });
}

function errorStatus(error: unknown): number | undefined {
  if (error === null || typeof error !== "object") {
    return undefined;
  }
  const record = error as Record<string, unknown>;
  for (const key of ["status", "statusCode", "code"]) {
    const value = record[key];
    if (typeof value === "number") {
      return value;
    }
  }
  return undefined;
}

export function isProviderQuotaError(error: unknown): boolean {
  const status = errorStatus(error);
  if (status === 402) {
    return true;
  }
  const code =
    error !== null && typeof error === "object"
      ? (error as Record<string, unknown>).code
      : undefined;
  if (code === "insufficient_quota" || code === "billing_not_active") {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /402|insufficient[_ ]quota|insufficient credits|payment required|quota exceeded|billing/i.test(
    message,
  );
}

function stableSettlementId(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 6);
}

export function buildSettlement(input: {
  state: ShiftState;
  stopReason: BudgetStopReason;
  limits: BudgetLimits;
  elapsedHours: number;
}): SettlementSummary {
  const { state, stopReason, limits, elapsedHours } = input;
  const finished: SettlementIssue[] = state.issues
    .filter((issue) => issue.status === "fixed" || issue.status === "quarantined")
    .map((issue) => ({
      issueId: issue.id,
      status: issue.status,
    }));
  const notStarted: SettlementIssue[] = state.issues
    .filter((issue) => issue.status === "pending" || issue.status === "in_progress")
    .map((issue) => ({
      issueId: issue.id,
      status: "not_started",
      reason:
        stopReason === "completed" || stopReason === "queue_empty"
          ? "not_reached"
          : stopReason,
    }));
  const currency = budgetCurrency(limits.workerMode);
  const resumable = notStarted.length > 0;
  const fingerprint = stableSettlementId(
    `${state.shiftId}:${stopReason}:${finished.length}:${notStarted.length}`,
  );

  return {
    settlementId: `settle-${fingerprint}`,
    stopReason,
    currency,
    finished,
    notStarted,
    resumable,
    elapsedHours,
    costUsd: state.totals.costUsd,
    ...(limits.maxHours === undefined ? {} : { maxHours: limits.maxHours }),
    ...(limits.maxCostUsd === undefined
      ? {}
      : { maxCostUsd: limits.maxCostUsd }),
    ...(limits.reserveUsd === undefined
      ? {}
      : { reserveUsd: resolveReserveUsd(limits.maxCostUsd, limits.reserveUsd) }),
  };
}
