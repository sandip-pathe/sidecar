import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parsePolicyDirectives } from "./policy.js";
import type { WorkerMode } from "./types.js";

export const SHIFT_CONFIG_RELATIVE_PATH = ".sidecar/config/shift.md";
export const DEFAULT_SHIFT_HOURS = 6;
export const DEFAULT_SHIFT_MAX_BUDGET_USD = 5;
export const DEFAULT_SHIFT_RESERVE_USD = 0.2;
export const DEFAULT_SHIFT_WORKER: WorkerMode = "tirion";

export interface ShiftConfig {
  maxWindowHours: number;
  maxBudgetUsd: number;
  // Same semantics as --reserve-usd: <= 1 is a fraction of the budget,
  // larger values are an absolute USD amount kept unspent.
  reserveUsd: number;
  worker: WorkerMode;
  sonar: boolean;
  webhookUrl?: string | undefined;
}

export function defaultShiftConfig(): ShiftConfig {
  return {
    maxWindowHours: DEFAULT_SHIFT_HOURS,
    maxBudgetUsd: DEFAULT_SHIFT_MAX_BUDGET_USD,
    reserveUsd: DEFAULT_SHIFT_RESERVE_USD,
    worker: DEFAULT_SHIFT_WORKER,
    sonar: false,
  };
}

function parsePositiveNumber(
  value: string | undefined,
  name: string,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive number (got: ${value})`);
  }

  return parsed;
}

function parseWorker(value: string | undefined): WorkerMode | undefined {
  if (value === undefined) {
    return undefined;
  }

  const normalized = value.trim().toLowerCase();
  if (normalized === "tirion" || normalized === "api") {
    return normalized;
  }

  throw new Error(
    `worker must be either 'tirion' or 'api' (got: ${value})`,
  );
}

function parseBoolean(value: string | undefined): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }

  const normalized = value.trim().toLowerCase();
  if (["true", "yes", "y", "enabled", "on", "1"].includes(normalized)) {
    return true;
  }
  if (["false", "no", "n", "disabled", "off", "0"].includes(normalized)) {
    return false;
  }

  return undefined;
}

export function parseShiftConfig(content: string): ShiftConfig {
  const directives = parsePolicyDirectives(content);
  const config = defaultShiftConfig();

  const hours = parsePositiveNumber(
    directives["max-window-hours"] ?? directives["hours"],
    "max-window-hours",
  );
  if (hours !== undefined) {
    config.maxWindowHours = hours;
  }

  const budget = parsePositiveNumber(
    directives["max-budget-usd"] ?? directives["max-cost-usd"],
    "max-budget-usd",
  );
  if (budget !== undefined) {
    config.maxBudgetUsd = budget;
  }

  const reserve = parsePositiveNumber(directives["reserve-usd"], "reserve-usd");
  if (reserve !== undefined) {
    config.reserveUsd = reserve;
  }

  const worker = parseWorker(directives["worker"]);
  if (worker !== undefined) {
    config.worker = worker;
  }

  const sonar = parseBoolean(directives["sonar"]);
  if (sonar !== undefined) {
    config.sonar = sonar;
  }

  const webhookUrl = directives["webhook-url"]?.trim();
  if (webhookUrl !== undefined && webhookUrl.length > 0) {
    config.webhookUrl = webhookUrl;
  }

  return config;
}

export function renderShiftConfig(config: ShiftConfig): string {
  const lines = [
    "# Shift Policy",
    "",
    "# Nightly shift limits captured during `sidecar init` onboarding.",
    "# Override for one night only: `sidecar night --hours 4 --max-cost-usd 3`.",
    `max-window-hours: ${config.maxWindowHours}`,
    `max-budget-usd: ${config.maxBudgetUsd}`,
    `reserve-usd: ${config.reserveUsd}`,
    `worker: ${config.worker}`,
    `sonar: ${config.sonar ? "enabled" : "disabled"}`,
  ];

  if (config.webhookUrl !== undefined && config.webhookUrl.length > 0) {
    lines.push(`webhook-url: ${config.webhookUrl}`);
  }

  lines.push("");

  return lines.join("\n");
}

export function readShiftConfig(repoPath: string): ShiftConfig | null {
  const configPath = join(resolve(repoPath), SHIFT_CONFIG_RELATIVE_PATH);

  if (!existsSync(configPath)) {
    return null;
  }

  return parseShiftConfig(readFileSync(configPath, "utf8"));
}

export function writeShiftConfig(
  repoPath: string,
  config: ShiftConfig,
): string {
  const absolutePath = join(resolve(repoPath), SHIFT_CONFIG_RELATIVE_PATH);
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, renderShiftConfig(config), "utf8");

  return SHIFT_CONFIG_RELATIVE_PATH;
}

export type NightLimitSource = "flag" | "env" | "config" | "default";

export interface NightPlan {
  repoPath: string;
  hours: number;
  maxCostUsd: number;
  reserveUsd: number;
  worker: WorkerMode;
  sources: {
    hours: NightLimitSource;
    maxCostUsd: NightLimitSource;
    reserveUsd: NightLimitSource;
    worker: NightLimitSource;
  };
  shiftConfigFound: boolean;
}

export interface ResolveNightPlanInput {
  repoPath: string;
  hours?: string | number | undefined;
  maxCostUsd?: string | number | undefined;
  reserveUsd?: string | number | undefined;
  worker?: string | WorkerMode | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

function toNumber(
  value: string | number | undefined,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  const parsed = typeof value === "number" ? value : Number.parseFloat(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Not a number: ${String(value)}`);
  }

  return parsed;
}

// Resolution order for every nightly limit: flag > env > config > default.
export function resolveNightPlan(input: ResolveNightPlanInput): NightPlan {
  const env = input.env ?? process.env;
  const config = readShiftConfig(input.repoPath);
  const defaults = config ?? defaultShiftConfig();

  const flagHours = toNumber(input.hours);
  const envHours = parsePositiveNumber(env.SIDECAR_HOURS, "SIDECAR_HOURS");
  const hours = flagHours ?? envHours ?? defaults.maxWindowHours;
  if (hours <= 0) {
    throw new Error("--hours must be a positive number");
  }

  const flagBudget = toNumber(input.maxCostUsd);
  const envBudget = parsePositiveNumber(
    env.SIDECAR_MAX_COST_USD,
    "SIDECAR_MAX_COST_USD",
  );
  const maxCostUsd = flagBudget ?? envBudget ?? defaults.maxBudgetUsd;
  if (maxCostUsd < 0) {
    throw new Error("--max-cost-usd must be a non-negative number");
  }

  const flagReserve = toNumber(input.reserveUsd);
  const envReserve = parsePositiveNumber(
    env.SIDECAR_RESERVE_USD,
    "SIDECAR_RESERVE_USD",
  );
  const reserveUsd = flagReserve ?? envReserve ?? defaults.reserveUsd;
  if (reserveUsd < 0) {
    throw new Error("--reserve-usd must be a non-negative number");
  }

  const flagWorker =
    typeof input.worker === "string" ? parseWorker(input.worker) : input.worker;
  const envWorker = parseWorker(env.SIDECAR_WORKER);
  const worker = flagWorker ?? envWorker ?? defaults.worker;

  return {
    repoPath: resolve(input.repoPath),
    hours,
    maxCostUsd,
    reserveUsd,
    worker,
    sources: {
      hours:
        flagHours !== undefined
          ? "flag"
          : envHours !== undefined
            ? "env"
            : config !== null
              ? "config"
              : "default",
      maxCostUsd:
        flagBudget !== undefined
          ? "flag"
          : envBudget !== undefined
            ? "env"
            : config !== null
              ? "config"
              : "default",
      reserveUsd:
        flagReserve !== undefined
          ? "flag"
          : envReserve !== undefined
            ? "env"
            : config !== null
              ? "config"
              : "default",
      worker:
        flagWorker !== undefined
          ? "flag"
          : envWorker !== undefined
            ? "env"
            : config !== null
              ? "config"
              : "default",
    },
    shiftConfigFound: config !== null,
  };
}
