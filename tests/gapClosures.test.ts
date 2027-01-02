import { existsSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  budgetCurrency,
  buildSettlement,
  effectiveCostLimit,
  evaluateBudgetStop,
  isProviderQuotaError,
  orderIssuesByBudget,
  remainingBudgetFraction,
  resolveReserveUsd,
} from "../src/budget.js";
import {
  costUsdLabel,
  costUsdNote,
  usageCostUsd,
  usdRateConfigured,
} from "../src/cost.js";
import {
  evaluateBlastRadius,
  isGeneratedPath,
} from "../src/oracles/blastRadius.js";
import {
  estimateModelCostUsd,
  ModelConfigError,
  validateModelId,
  validateStartupModelConfig,
} from "../src/proposer/router.js";
import {
  ensureUniqueIssueIds,
  stableIssueId,
} from "../src/scanner.js";
import {
  acquireShiftLock,
  createInitialShiftState,
  getLockPath,
} from "../src/state.js";
import type { DiffStats, IssueItem, ShiftState } from "../src/types.js";
import { cleanupTempDir, createTempDir } from "./helpers.js";

const temporaryDirs: string[] = [];
const envKeys = [
  "FIREWORKS_API_KEY",
  "FIREWORKS_BASE_URL",
  "FIREWORKS_INPUT_USD_PER_MILLION",
  "FIREWORKS_MODEL",
  "FIREWORKS_OUTPUT_USD_PER_MILLION",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "SIDECAR_FAST_INPUT_USD_PER_MILLION",
  "SIDECAR_FAST_MODEL",
  "SIDECAR_FAST_OUTPUT_USD_PER_MILLION",
  "SIDECAR_STRONG_MODEL",
  "SIDECAR_KNOWN_MODELS",
  "FIREWORKS_INPUT_USD_PER_MILLION",
  "FIREWORKS_OUTPUT_USD_PER_MILLION",
] as const;
const savedEnv = Object.fromEntries(
  envKeys.map((key) => [key, process.env[key]]),
) as Record<(typeof envKeys)[number], string | undefined>;

function createDir(): string {
  const dir = createTempDir("sidecar-gap-");
  temporaryDirs.push(dir);
  return dir;
}

function restoreEnv(): void {
  for (const key of envKeys) {
    const value = savedEnv[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

afterEach(() => {
  restoreEnv();
  for (const dir of temporaryDirs.splice(0)) {
    cleanupTempDir(dir);
  }
});

function issue(
  overrides: Partial<IssueItem> & Pick<IssueItem, "id" | "category">,
): IssueItem {
  return {
    filePath: "src/a.ts",
    line: 1,
    ruleId: "rule",
    message: "message",
    status: "pending",
    ...overrides,
  };
}

function diffStats(files: DiffStats["files"]): DiffStats {
  return {
    filesChanged: files.length,
    linesAdded: files.reduce((total, file) => total + file.linesAdded, 0),
    linesDeleted: files.reduce((total, file) => total + file.linesDeleted, 0),
    files,
  };
}

describe("shift lock", () => {
  it("rejects a second holder, releases cleanly, and recovers a stale lock", () => {
    const runDir = createDir();
    const lock = acquireShiftLock(runDir, { pid: process.pid });
    expect(existsSync(getLockPath(runDir))).toBe(true);

    expect(() => acquireShiftLock(runDir, { pid: 222 })).toThrow(/locked/);

    lock.release();
    expect(existsSync(getLockPath(runDir))).toBe(false);

    // Stale lock: dead pid is recovered even if freshly written.
    writeFileSync(
      getLockPath(runDir),
      JSON.stringify({
        pid: 999_999,
        acquiredAt: new Date().toISOString(),
      }),
    );
    const recovered = acquireShiftLock(runDir, { pid: 333 });
    expect(recovered.pid).toBe(333);
    recovered.release();

    // Stale lock: old age is recovered even for a live pid.
    writeFileSync(
      getLockPath(runDir),
      JSON.stringify({
        pid: process.pid,
        acquiredAt: new Date(Date.now() - 10_000).toISOString(),
      }),
    );
    const ageRecovered = acquireShiftLock(runDir, {
      pid: 444,
      staleMs: 1_000,
    });
    expect(ageRecovered.pid).toBe(444);
    ageRecovered.release();
  });
});

describe("budget semantics", () => {
  it("resolves reserve fractions and absolute amounts", () => {
    expect(resolveReserveUsd(10, 0.2)).toBeCloseTo(2);
    expect(resolveReserveUsd(10, 3)).toBe(3);
    expect(resolveReserveUsd(10, 20)).toBe(10);
    expect(resolveReserveUsd(undefined, 0.2)).toBe(0);
    expect(effectiveCostLimit(10, 0.2)).toBeCloseTo(8);
  });

  it("classifies reserve, max cost, quota, and subscription-worker caps", () => {
    expect(
      evaluateBudgetStop({
        elapsedHours: 0,
        costUsd: 8,
        limits: { maxCostUsd: 10, reserveUsd: 0.2, workerMode: "api" },
      }),
    ).toBe("budget_reserve");
    expect(
      evaluateBudgetStop({
        elapsedHours: 0,
        costUsd: 10,
        limits: { maxCostUsd: 10, reserveUsd: 0.2, workerMode: "api" },
      }),
    ).toBe("max_cost_usd");
    expect(
      evaluateBudgetStop({
        elapsedHours: 0,
        costUsd: 999,
        limits: { maxCostUsd: 10, workerMode: "tirion" },
      }),
    ).toBeUndefined();
    expect(budgetCurrency("tirion")).toBe("cycles");
    expect(budgetCurrency("api")).toBe("usd");
    expect(isProviderQuotaError({ status: 402 })).toBe(true);
    expect(isProviderQuotaError(new Error("insufficient credits"))).toBe(true);
    expect(isProviderQuotaError(new Error("unrelated failure"))).toBe(false);
  });

  it("returns the smallest remaining fraction across limits", () => {
    expect(
      remainingBudgetFraction({
        elapsedHours: 1,
        costUsd: 0,
        limits: {},
      }),
    ).toBe(1);
    expect(
      remainingBudgetFraction({
        elapsedHours: 1,
        costUsd: 0,
        limits: { maxHours: 4 },
      }),
    ).toBeCloseTo(0.75);
    expect(
      remainingBudgetFraction({
        elapsedHours: 0,
        costUsd: 4,
        limits: { maxCostUsd: 10, workerMode: "api" },
      }),
    ).toBeCloseTo(0.6);
    expect(
      remainingBudgetFraction({
        elapsedHours: 0,
        costUsd: 999,
        limits: { maxCostUsd: 10, workerMode: "tirion" },
      }),
    ).toBe(1);
    expect(
      remainingBudgetFraction({
        elapsedHours: 2,
        costUsd: 1,
        limits: {
          maxHours: 4,
          maxCostUsd: 10,
          reserveUsd: 0.5,
          workerMode: "api",
        },
      }),
    ).toBeCloseTo(0.5);
    expect(
      remainingBudgetFraction({
        elapsedHours: 0,
        costUsd: 0,
        limits: { maxHours: 0, maxCostUsd: 0 },
      }),
    ).toBe(1);
  });

  it("orders cheaper categories first only when the budget is tight", () => {
    const issues = [
      issue({ id: "test-1", category: "test" }),
      issue({ id: "slop-1", category: "slop" }),
      issue({ id: "lint-1", category: "lint" }),
    ];
    expect(orderIssuesByBudget(issues, 0.8).map((item) => item.id)).toEqual([
      "test-1",
      "slop-1",
      "lint-1",
    ]);
    expect(orderIssuesByBudget(issues, 0.1).map((item) => item.id)).toEqual([
      "slop-1",
      "lint-1",
      "test-1",
    ]);
  });

  it("builds a resumable settlement report", () => {
    const base = createInitialShiftState({
      shiftId: "shift-gap",
      repoPath: "D:/repo",
      model: "test-model",
      now: "2026-12-19T12:00:00.000Z",
      issues: [
        issue({ id: "fixed-1", category: "lint", status: "fixed" }),
        issue({ id: "quarantined-1", category: "test", status: "quarantined" }),
        issue({ id: "pending-1", category: "slop", status: "pending" }),
      ],
    });
    const state: ShiftState = {
      ...base,
      totals: { ...base.totals, costUsd: 1.25 },
    };
    const settlement = buildSettlement({
      state,
      stopReason: "budget_reserve",
      limits: { maxCostUsd: 10, reserveUsd: 0.2, workerMode: "api" },
      elapsedHours: 1.5,
    });

    expect(settlement.currency).toBe("usd");
    expect(settlement.resumable).toBe(true);
    expect(settlement.finished.map((item) => item.issueId)).toEqual([
      "fixed-1",
      "quarantined-1",
    ]);
    expect(settlement.notStarted).toEqual([
      { issueId: "pending-1", status: "not_started", reason: "budget_reserve" },
    ]);
    expect(settlement.reserveUsd).toBeCloseTo(2);
    expect(settlement.costUsd).toBe(1.25);
  });
});

describe("honest cost labels", () => {
  it("labels unconfigured USD rates instead of implying free", () => {
    expect(costUsdLabel(0, false)).toContain("USD rate not configured");
    expect(costUsdLabel(0, true)).toContain("estimated USD");
    expect(costUsdNote(1.5, false)).toContain("estimated USD");
  });

  it("reports configured USD rates from env and prices usage", () => {
    delete process.env.FIREWORKS_INPUT_USD_PER_MILLION;
    delete process.env.FIREWORKS_OUTPUT_USD_PER_MILLION;
    expect(usdRateConfigured()).toBe(false);
    expect(usageCostUsd({ promptTokens: 1_000_000, completionTokens: 0 })).toBe(0);

    process.env.FIREWORKS_INPUT_USD_PER_MILLION = "1.5";
    expect(usdRateConfigured()).toBe(false);
    process.env.FIREWORKS_OUTPUT_USD_PER_MILLION = "2.5";
    expect(usdRateConfigured()).toBe(true);
    expect(
      usageCostUsd({ promptTokens: 1_000_000, completionTokens: 2_000_000 }),
    ).toBeCloseTo(6.5);
  });
});

describe("issue id collisions", () => {
  it("adds a deterministic shift-scoped suffix to duplicate ids", () => {
    const base = issue({ id: "same-id", category: "lint" });
    const local = issue({ id: "same-id", category: "lint" });
    const first = ensureUniqueIssueIds([base, local], "shift-a");
    const second = ensureUniqueIssueIds([base, local], "shift-a");
    const otherShift = ensureUniqueIssueIds([base, local], "shift-b");

    expect(first[0]?.id).toBe("same-id");
    expect(first[1]?.id).toMatch(/^same-id-[0-9a-f]{6}$/);
    expect(second[1]?.id).toBe(first[1]?.id);
    expect(otherShift[1]?.id).not.toBe(first[1]?.id);
  });

  it("separates cross-source ids and keeps local ids stable", () => {
    const local = stableIssueId("lint", "src/a.ts", 4, "rule");
    expect(local).toBe(stableIssueId("lint", "src/a.ts", 4, "rule", "local"));
    expect(stableIssueId("lint", "src/a.ts", 4, "rule", "sonar")).not.toBe(
      local,
    );
  });
});

describe("startup model validation", () => {
  it("fails fast on placeholder or unknown model ids and accepts defaults", () => {
    for (const key of envKeys) {
      delete process.env[key];
    }
    expect(validateStartupModelConfig().strong.modelId).toBe("gpt-6-luna");
    expect(validateModelId("gpt-6-luna", "strong tasks")).toBe("gpt-6-luna");
    process.env.SIDECAR_FAST_INPUT_USD_PER_MILLION = "0.1";
    process.env.SIDECAR_FAST_OUTPUT_USD_PER_MILLION = "0.2";
    expect(estimateModelCostUsd(10, 20, "fast")).toBeCloseTo(0.000005, 12);
    delete process.env.SIDECAR_FAST_INPUT_USD_PER_MILLION;
    delete process.env.SIDECAR_FAST_OUTPUT_USD_PER_MILLION;
    process.env.OPENAI_API_KEY = "openai-test-key";
    process.env.FIREWORKS_API_KEY = "fw-test-key";
    process.env.FIREWORKS_INPUT_USD_PER_MILLION = "0.3";
    process.env.FIREWORKS_OUTPUT_USD_PER_MILLION = "1.2";
    expect(estimateModelCostUsd(1_000_000, 1_000_000, "fast")).toBe(0);
    delete process.env.OPENAI_API_KEY;
    expect(estimateModelCostUsd(1_000_000, 1_000_000, "fast")).toBe(1.5);

    expect(() =>
      validateStartupModelConfig({ fallbackModel: "unknown" }),
    ).toThrow(ModelConfigError);
    expect(() =>
      validateStartupModelConfig({ fallbackModel: "bad model id" }),
    ).toThrow(/Invalid model ID/);

    process.env.FIREWORKS_API_KEY = "fw-test-key";
    process.env.FIREWORKS_MODEL = "accounts/fireworks/models/allowed";
    process.env.SIDECAR_KNOWN_MODELS = "accounts/fireworks/models/other";
    expect(() => validateStartupModelConfig()).toThrow(/Unknown model ID/);

    process.env.SIDECAR_KNOWN_MODELS =
      "accounts/fireworks/models/allowed";
    const validated = validateStartupModelConfig();
    expect(validated.fast.modelId).toBe("accounts/fireworks/models/allowed");
    expect(validated.strong.modelId).toBe("accounts/fireworks/models/allowed");
  });
});

describe("blast radius binary and generated files", () => {
  it("rejects binary and generated files even within line limits", () => {
    const binary = evaluateBlastRadius(
      diffStats([
        {
          path: "assets/logo.png",
          linesAdded: 0,
          linesDeleted: 0,
          binary: true,
        },
      ]),
    );
    expect(binary.passed).toBe(false);
    expect(binary.binaryFiles).toEqual(["assets/logo.png"]);
    expect(binary.reasons.join(" ")).toContain("Binary files changed");

    const generated = evaluateBlastRadius(
      diffStats([
        { path: "dist/app.js", linesAdded: 1, linesDeleted: 0, binary: false },
        {
          path: "src/schema.generated.ts",
          linesAdded: 1,
          linesDeleted: 0,
          binary: false,
        },
      ]),
    );
    expect(generated.passed).toBe(false);
    expect(generated.generatedFiles).toEqual([
      "dist/app.js",
      "src/schema.generated.ts",
    ]);
    expect(isGeneratedPath("src/normal.ts")).toBe(false);
  });
});
