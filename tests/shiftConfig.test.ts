import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SHIFT_HOURS,
  DEFAULT_SHIFT_MAX_BUDGET_USD,
  DEFAULT_SHIFT_RESERVE_USD,
  DEFAULT_SHIFT_WORKER,
  SHIFT_CONFIG_RELATIVE_PATH,
  defaultShiftConfig,
  parseShiftConfig,
  readShiftConfig,
  renderShiftConfig,
  resolveNightPlan,
  writeShiftConfig,
  type ShiftConfig,
} from "../src/shiftConfig.js";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

const temporaryDirs: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirs.splice(0)) {
    cleanupTempDir(directory);
  }
});

function tempRepo(prefix: string): string {
  const repoPath = createTempDir(prefix);
  temporaryDirs.push(repoPath);
  return repoPath;
}

describe("shift config defaults and parsing", () => {
  it("exposes the documented defaults (6h, $5, 20% reserve, tirion)", () => {
    expect(DEFAULT_SHIFT_HOURS).toBe(6);
    expect(DEFAULT_SHIFT_MAX_BUDGET_USD).toBe(5);
    expect(DEFAULT_SHIFT_RESERVE_USD).toBe(0.2);
    expect(DEFAULT_SHIFT_WORKER).toBe("tirion");
    expect(defaultShiftConfig()).toEqual({
      maxWindowHours: 6,
      maxBudgetUsd: 5,
      reserveUsd: 0.2,
      worker: "tirion",
      sonar: false,
    });
  });

  it("round-trips every field through renderShiftConfig and parseShiftConfig", () => {
    const config: ShiftConfig = {
      maxWindowHours: 4,
      maxBudgetUsd: 3,
      reserveUsd: 0.25,
      worker: "api",
      sonar: true,
      webhookUrl: "https://discord.example/webhook",
    };

    const rendered = renderShiftConfig(config);

    expect(rendered).toContain("max-window-hours: 4");
    expect(rendered).toContain("max-budget-usd: 3");
    expect(rendered).toContain("reserve-usd: 0.25");
    expect(rendered).toContain("worker: api");
    expect(rendered).toContain("sonar: enabled");
    expect(rendered).toContain("webhook-url: https://discord.example/webhook");
    expect(parseShiftConfig(rendered)).toEqual(config);
  });

  it("falls back to defaults for missing directives and ignores comments", () => {
    const parsed = parseShiftConfig(
      [
        "# Shift Policy",
        "# max-window-hours: 99",
        "max-window-hours: 2",
        "sonar: disabled",
        "",
      ].join("\n"),
    );

    expect(parsed.maxWindowHours).toBe(2);
    expect(parsed.maxBudgetUsd).toBe(DEFAULT_SHIFT_MAX_BUDGET_USD);
    expect(parsed.reserveUsd).toBe(DEFAULT_SHIFT_RESERVE_USD);
    expect(parsed.worker).toBe(DEFAULT_SHIFT_WORKER);
    expect(parsed.sonar).toBe(false);
    expect(parsed.webhookUrl).toBeUndefined();
  });

  it("accepts legacy alias directive names", () => {
    const parsed = parseShiftConfig(
      ["hours: 8", "max-cost-usd: 12", "reserve-usd: 2"].join("\n"),
    );

    expect(parsed.maxWindowHours).toBe(8);
    expect(parsed.maxBudgetUsd).toBe(12);
    expect(parsed.reserveUsd).toBe(2);
  });

  it("rejects invalid numbers and workers instead of silently ignoring them", () => {
    expect(() => parseShiftConfig("max-window-hours: zero")).toThrow(
      /max-window-hours must be a positive number/,
    );
    expect(() => parseShiftConfig("max-budget-usd: -1")).toThrow(
      /max-budget-usd must be a positive number/,
    );
    expect(() => parseShiftConfig("worker: robot")).toThrow(
      /worker must be either 'tirion' or 'api'/,
    );
  });

  it("writes and reads .sidecar/config/shift.md", () => {
    const repoPath = tempRepo("sidecar-shift-");

    expect(readShiftConfig(repoPath)).toBeNull();

    const config: ShiftConfig = {
      maxWindowHours: 5,
      maxBudgetUsd: 4,
      reserveUsd: 1,
      worker: "tirion",
      sonar: false,
    };
    const relativePath = writeShiftConfig(repoPath, config);

    expect(relativePath).toBe(SHIFT_CONFIG_RELATIVE_PATH);
    expect(existsSync(join(repoPath, SHIFT_CONFIG_RELATIVE_PATH))).toBe(true);
    expect(readShiftConfig(repoPath)).toEqual(config);
    expect(
      readFileSync(join(repoPath, SHIFT_CONFIG_RELATIVE_PATH), "utf8"),
    ).toContain("max-window-hours: 5");
  });
});

describe("resolveNightPlan resolution chain (flag > env > config > default)", () => {
  it("uses defaults with source 'default' when nothing is configured", () => {
    const repoPath = tempRepo("sidecar-plan-default-");

    const plan = resolveNightPlan({ repoPath, env: {} });

    expect(plan.hours).toBe(6);
    expect(plan.maxCostUsd).toBe(5);
    expect(plan.reserveUsd).toBe(0.2);
    expect(plan.worker).toBe("tirion");
    expect(plan.shiftConfigFound).toBe(false);
    expect(plan.sources).toEqual({
      hours: "default",
      maxCostUsd: "default",
      reserveUsd: "default",
      worker: "default",
    });
  });

  it("reads saved answers from shift.md with source 'config'", () => {
    const repoPath = tempRepo("sidecar-plan-config-");
    writeShiftConfig(repoPath, {
      maxWindowHours: 4,
      maxBudgetUsd: 3,
      reserveUsd: 0.5,
      worker: "api",
      sonar: false,
    });

    const plan = resolveNightPlan({ repoPath, env: {} });

    expect(plan.hours).toBe(4);
    expect(plan.maxCostUsd).toBe(3);
    expect(plan.reserveUsd).toBe(0.5);
    expect(plan.worker).toBe("api");
    expect(plan.shiftConfigFound).toBe(true);
    expect(plan.sources).toEqual({
      hours: "config",
      maxCostUsd: "config",
      reserveUsd: "config",
      worker: "config",
    });
  });

  it("lets env vars override shift.md with source 'env'", () => {
    const repoPath = tempRepo("sidecar-plan-env-");
    writeShiftConfig(repoPath, {
      maxWindowHours: 4,
      maxBudgetUsd: 3,
      reserveUsd: 0.5,
      worker: "api",
      sonar: false,
    });

    const plan = resolveNightPlan({
      repoPath,
      env: {
        SIDECAR_HOURS: "8",
        SIDECAR_MAX_COST_USD: "7.5",
        SIDECAR_RESERVE_USD: "2",
        SIDECAR_WORKER: "tirion",
      },
    });

    expect(plan.hours).toBe(8);
    expect(plan.maxCostUsd).toBe(7.5);
    expect(plan.reserveUsd).toBe(2);
    expect(plan.worker).toBe("tirion");
    expect(plan.sources).toEqual({
      hours: "env",
      maxCostUsd: "env",
      reserveUsd: "env",
      worker: "env",
    });
  });

  it("lets flags override both env and shift.md with source 'flag'", () => {
    const repoPath = tempRepo("sidecar-plan-flag-");
    writeShiftConfig(repoPath, {
      maxWindowHours: 4,
      maxBudgetUsd: 3,
      reserveUsd: 0.5,
      worker: "api",
      sonar: false,
    });

    const plan = resolveNightPlan({
      repoPath,
      hours: "1",
      maxCostUsd: "2",
      reserveUsd: "0.1",
      worker: "tirion",
      env: {
        SIDECAR_HOURS: "8",
        SIDECAR_MAX_COST_USD: "7.5",
        SIDECAR_RESERVE_USD: "2",
        SIDECAR_WORKER: "api",
      },
    });

    expect(plan.hours).toBe(1);
    expect(plan.maxCostUsd).toBe(2);
    expect(plan.reserveUsd).toBe(0.1);
    expect(plan.worker).toBe("tirion");
    expect(plan.sources).toEqual({
      hours: "flag",
      maxCostUsd: "flag",
      reserveUsd: "flag",
      worker: "flag",
    });
  });

  it("rejects invalid flag, env, and worker values", () => {
    const repoPath = tempRepo("sidecar-plan-invalid-");

    expect(() => resolveNightPlan({ repoPath, hours: "0", env: {} })).toThrow(
      /--hours must be a positive number/,
    );
    expect(() =>
      resolveNightPlan({ repoPath, maxCostUsd: "-1", env: {} }),
    ).toThrow(/--max-cost-usd must be a non-negative number/);
    expect(() =>
      resolveNightPlan({ repoPath, reserveUsd: "-0.5", env: {} }),
    ).toThrow(/--reserve-usd must be a non-negative number/);
    expect(() =>
      resolveNightPlan({ repoPath, hours: "abc", env: {} }),
    ).toThrow(/Not a number/);
    expect(() =>
      resolveNightPlan({ repoPath, env: { SIDECAR_HOURS: "-3" } }),
    ).toThrow(/SIDECAR_HOURS must be a positive number/);
    expect(() =>
      resolveNightPlan({ repoPath, env: { SIDECAR_WORKER: "robot" } }),
    ).toThrow(/worker must be either 'tirion' or 'api'/);
  });

  it("accepts a zero budget and zero reserve flag", () => {
    const repoPath = tempRepo("sidecar-plan-zero-");

    const plan = resolveNightPlan({
      repoPath,
      maxCostUsd: "0",
      reserveUsd: "0",
      env: {},
    });

    expect(plan.maxCostUsd).toBe(0);
    expect(plan.reserveUsd).toBe(0);
  });

  it("reads an existing shift.md file from disk", () => {
    const repoPath = tempRepo("sidecar-plan-disk-");
    writeRepoFile(
      repoPath,
      SHIFT_CONFIG_RELATIVE_PATH,
      renderShiftConfig({
        maxWindowHours: 3,
        maxBudgetUsd: 2,
        reserveUsd: 0.1,
        worker: "tirion",
        sonar: false,
      }),
    );

    const plan = resolveNightPlan({ repoPath, env: {} });

    expect(plan.hours).toBe(3);
    expect(plan.sources.hours).toBe("config");
  });
});
