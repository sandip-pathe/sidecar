import { createInterface } from "node:readline/promises";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { runInit, type InitResult, type McpAgent } from "./init.js";
import {
  defaultShiftConfig,
  readShiftConfig,
  type ShiftConfig,
} from "./shiftConfig.js";
import type { WorkerMode } from "./types.js";

export type PromptFn = (
  question: string,
  defaultValue: string,
) => Promise<string>;

export interface PromptSession {
  prompt: PromptFn;
  close(): void;
}

export function createReadlinePromptSession(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): PromptSession {
  const readline = createInterface({ input, output });

  return {
    prompt: async (question, defaultValue) => {
      const answer = await readline.question(`${question} [${defaultValue}]: `);
      const trimmed = answer.trim();
      return trimmed.length === 0 ? defaultValue : trimmed;
    },
    close: () => {
      readline.close();
    },
  };
}

export function commandOnPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  // TIRION_BIN may point at an absolute path the shell lookup would miss.
  const override = command === "tirion" ? env.TIRION_BIN : undefined;
  if (override !== undefined && override.length > 0) {
    return existsSync(override);
  }

  const lookup = process.platform === "win32" ? "where" : "which";
  const result = spawnSync(lookup, [command], {
    stdio: "ignore",
    env,
  });

  return result.status === 0;
}

export interface InitWizardOptions {
  repoPath: string;
  interactive: boolean;
  night?: boolean | undefined;
  hours?: number | undefined;
  maxCostUsd?: number | undefined;
  reserveUsd?: number | undefined;
  worker?: WorkerMode | undefined;
  sonar?: boolean | undefined;
  webhookUrl?: string | undefined;
  hook?: boolean | undefined;
  mcp?: boolean | undefined;
  mcpAgent?: McpAgent | undefined;
  promptSession?: PromptSession | undefined;
  tirionDetected?: boolean | undefined;
}

export interface InitWizardResult extends InitResult {
  plan: ShiftConfig;
  interactive: boolean;
  usedDefaultsOnly: boolean;
  nightConfigured: boolean;
  tirionDetected: boolean;
}

const MAX_PROMPT_ATTEMPTS = 3;

function parsePositive(value: string, label: string): number {
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${label} must be a positive number (got: ${value})`);
  }
  return parsed;
}

function parseNonNegative(value: string, label: string): number {
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${label} must be a non-negative number (got: ${value})`);
  }
  return parsed;
}

function parseWorkerAnswer(value: string): WorkerMode {
  const normalized = value.trim().toLowerCase();
  if (normalized === "tirion" || normalized === "api") {
    return normalized;
  }
  throw new Error(`worker must be either 'tirion' or 'api' (got: ${value})`);
}

async function promptUntilValid(
  session: PromptSession,
  question: string,
  defaultValue: string,
  parse: (value: string) => unknown,
): Promise<string> {
  let lastError = "";

  for (let attempt = 0; attempt < MAX_PROMPT_ATTEMPTS; attempt += 1) {
    const answer = await session.prompt(
      lastError.length === 0 ? question : `${question} (${lastError})`,
      defaultValue,
    );

    try {
      parse(answer);
      return answer;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }

  throw new Error(`No valid answer after ${MAX_PROMPT_ATTEMPTS} attempts: ${question}`);
}

function hasExplicitInput(options: InitWizardOptions): boolean {
  return (
    options.night === true ||
    options.hours !== undefined ||
    options.maxCostUsd !== undefined ||
    options.reserveUsd !== undefined ||
    options.worker !== undefined ||
    options.sonar !== undefined ||
    options.webhookUrl !== undefined
  );
}

function parseOptIn(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (["y", "yes"].includes(normalized)) return true;
  if (["n", "no", ""].includes(normalized)) return false;
  throw new Error(`answer yes or no (got: ${value})`);
}

export async function runInitWizard(
  options: InitWizardOptions,
): Promise<InitWizardResult> {
  const existing = readShiftConfig(options.repoPath);
  const defaults = existing ?? defaultShiftConfig();
  const session =
    options.promptSession ??
    (options.interactive ? createReadlinePromptSession() : null);
  const tirionDetected = options.tirionDetected ?? commandOnPath("tirion");

  let plan: ShiftConfig;
  let usedDefaultsOnly = false;
  let nightConfigured = existing !== null || hasExplicitInput(options);

  try {
    if (options.interactive && session !== null && !nightConfigured) {
      nightConfigured = await promptUntilValid(
        session,
        "Configure optional model-assisted night runs? (y/N)",
        "no",
        parseOptIn,
      ).then(parseOptIn);
    }

    if (nightConfigured && options.interactive && session !== null) {
      // Night settings are asked only after an explicit opt-in or when an
      // existing shift.md is being edited.
      const hoursAnswer =
        options.hours !== undefined
          ? String(options.hours)
          : await promptUntilValid(
              session,
              "Max window in hours for optional night runs",
              String(defaults.maxWindowHours),
              (value) => parsePositive(value, "max window hours"),
            );
      const budgetAnswer =
        options.maxCostUsd !== undefined
          ? String(options.maxCostUsd)
          : await promptUntilValid(
              session,
              "Max budget in USD for optional night runs",
              String(defaults.maxBudgetUsd),
              (value) => parseNonNegative(value, "max budget"),
            );
      const reserveAnswer =
        options.reserveUsd !== undefined
          ? String(options.reserveUsd)
          : await promptUntilValid(
              session,
              "Reserve for your own session (USD, or a fraction like 0.2 = 20%)",
              String(defaults.reserveUsd),
              (value) => parseNonNegative(value, "reserve"),
            );
      const workerAnswer =
        options.worker !== undefined
          ? options.worker
          : await promptUntilValid(
              session,
              `Coding worker (tirion${
                tirionDetected ? " detected" : " not found on PATH"
              } / api)`,
              defaults.worker,
              parseWorkerAnswer,
            );
      const webhookAnswer =
        options.webhookUrl ?? (await session.prompt(
          "Morning report webhook URL (Discord/Slack, blank to skip)",
          defaults.webhookUrl ?? "",
        ));

      plan = {
        maxWindowHours: parsePositive(hoursAnswer, "max window hours"),
        maxBudgetUsd: parseNonNegative(budgetAnswer, "max budget"),
        reserveUsd: parseNonNegative(reserveAnswer, "reserve"),
        worker: typeof workerAnswer === "string"
          ? parseWorkerAnswer(workerAnswer)
          : workerAnswer,
        sonar: defaults.sonar,
        ...(webhookAnswer.trim().length === 0
          ? {}
          : { webhookUrl: webhookAnswer.trim() }),
      };
    } else {
      // --yes / agent / CI: flags first, then any saved answers, then the
      // printed defaults (6h, $5, 20% reserve, tirion).
      plan = {
        maxWindowHours: options.hours ?? defaults.maxWindowHours,
        maxBudgetUsd: options.maxCostUsd ?? defaults.maxBudgetUsd,
        reserveUsd: options.reserveUsd ?? defaults.reserveUsd,
        worker: options.worker ?? defaults.worker,
        sonar: options.sonar ?? defaults.sonar,
        ...(options.webhookUrl !== undefined
          ? { webhookUrl: options.webhookUrl }
          : defaults.webhookUrl !== undefined
            ? { webhookUrl: defaults.webhookUrl }
            : {}),
      };
      usedDefaultsOnly =
        nightConfigured && !hasExplicitInput(options) && existing === null;
    }
  } finally {
    if (session !== null && options.promptSession === undefined) {
      session.close();
    }
  }

  const result = runInit({
    repoPath: options.repoPath,
    ...(nightConfigured ? { shiftConfig: plan } : {}),
    persistShiftConfig: options.interactive || hasExplicitInput(options),
    hook: options.hook,
    mcp: options.mcp,
    mcpAgent: options.mcpAgent,
  });

  return {
    ...result,
    plan,
    interactive: options.interactive,
    usedDefaultsOnly,
    nightConfigured,
    tirionDetected,
  };
}
