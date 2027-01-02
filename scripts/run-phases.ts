#!/usr/bin/env node
import chalk from "chalk";
import { Command } from "commander";
import { execa } from "execa";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { z } from "zod";

const PhaseSchema = z.object({
  id: z.number().int().nonnegative(),
  name: z.string().min(1),
  description: z.string().min(1),
  run: z.array(z.string().min(1)).min(1),
});

const PhasePlanSchema = z.object({
  phases: z.array(PhaseSchema).min(1),
});

const PhaseStateSchema = z.object({
  completed: z.array(z.number().int().nonnegative()),
  failed: z.array(z.number().int().nonnegative()),
  updatedAt: z.string().min(1),
});

type Phase = z.infer<typeof PhaseSchema>;
type PhaseState = z.infer<typeof PhaseStateSchema>;

const DEFAULT_PLAN_PATH = "docs/phase-plan.json";
const DEFAULT_STATE_PATH = "runs/phase-state.json";
const DEFAULT_BATCH_SIZE = 2;

function resolveExecutable(command: string): string {
  if (
    process.platform === "win32" &&
    ["npm", "npx", "yarn", "pnpm"].includes(command)
  ) {
    return `${command}.cmd`;
  }

  return command;
}

function resolveRepoPath(rawPath: string, optionName: string): string {
  const base = resolve(process.cwd());
  const absolutePath = resolve(base, rawPath);
  const comparableBase =
    process.platform === "win32" ? base.toLowerCase() : base;
  const comparablePath =
    process.platform === "win32" ? absolutePath.toLowerCase() : absolutePath;

  if (
    comparablePath !== comparableBase &&
    !comparablePath.startsWith(`${comparableBase}${sep}`)
  ) {
    throw new Error(
      `${optionName} must stay inside the repository: ${rawPath}`,
    );
  }

  return absolutePath;
}

function safeRepoPath(rawPath: string, optionName: string): string {
  const resolved = realpathSync(rawPath);
  const baseDir = realpathSync(process.cwd());

  if (resolved !== baseDir && !resolved.startsWith(baseDir + sep)) {
    throw new Error(
      `${optionName} must stay inside the repository: ${rawPath}`,
    );
  }

  return resolved;
}

function loadPlan(planPath: string): Phase[] {
  if (!existsSync(planPath)) {
    throw new Error(`Phase plan not found: ${planPath}`);
  }

  const planFile = safeRepoPath(planPath, "--plan");

  const parsed = PhasePlanSchema.parse(
    JSON.parse(readFileSync(planFile, "utf8")) as unknown,
  );
  return parsed.phases;
}

function createState(): PhaseState {
  return {
    completed: [],
    failed: [],
    updatedAt: new Date().toISOString(),
  };
}

function loadState(statePath: string): PhaseState {
  if (!existsSync(statePath)) {
    return createState();
  }

  const stateFile = safeRepoPath(statePath, "--state-file");

  return PhaseStateSchema.parse(
    JSON.parse(readFileSync(stateFile, "utf8")) as unknown,
  );
}

function saveState(statePath: string, state: PhaseState): void {
  const absolutePath = resolveRepoPath(statePath, "--state-file");
  const directory = dirname(absolutePath);
  const temporaryPath = `${absolutePath}.tmp`;

  mkdirSync(directory, { recursive: true });

  writeFileSync(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  renameSync(temporaryPath, absolutePath);
}

function printPhase(phase: Phase): void {
  console.log(`${chalk.bold(`Phase ${phase.id}`)} ${chalk.cyan(phase.name)}`);
  console.log(chalk.dim(phase.description));
  console.log(chalk.dim(`Command: ${phase.run.join(" ")}`));
  console.log();
}

async function runPhase(phase: Phase): Promise<void> {
  const [command, ...args] = phase.run;

  if (command === undefined) {
    throw new Error(`Phase ${phase.id} has no command`);
  }

  await execa(resolveExecutable(command), args, {
    stdio: "inherit",
  });
}

function parsePositiveInteger(value: string, optionName: string): number {
  const parsed = Number.parseInt(value, 10);

  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${optionName} must be a positive integer`);
  }

  return parsed;
}

function parseNonnegativeInteger(value: string, optionName: string): number {
  const parsed = Number.parseInt(value, 10);

  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${optionName} must be a non-negative integer`);
  }

  return parsed;
}

async function main(): Promise<void> {
  const program = new Command();

  program
    .name("sidecar-phases")
    .description("Run Sidecar upgrade phases in automatic batches")
    .option("--plan <path>", "phase plan JSON file", DEFAULT_PLAN_PATH)
    .option(
      "--state-file <path>",
      "phase state checkpoint file",
      DEFAULT_STATE_PATH,
    )
    .option(
      "--batch-size <count>",
      "number of phases to run per batch",
      String(DEFAULT_BATCH_SIZE),
    )
    .option("--from <id>", "start phase ID (inclusive)")
    .option("--to <id>", "end phase ID (inclusive)")
    .option("--only <id>", "run exactly one phase, even if already completed")
    .option("--reset", "reset phase state before running")
    .option("--dry-run", "print commands without running them")
    .option("--continue-on-error", "continue after a failed phase")
    .option("--list", "list phases and exit");

  program.parse(process.argv);
  const options = program.opts();

  const phases = loadPlan(options.plan);
  const phaseIds = new Set(phases.map((phase) => phase.id));

  if (options.list === true) {
    for (const phase of phases) {
      printPhase(phase);
    }

    return;
  }

  const batchSize = parsePositiveInteger(options.batchSize, "--batch-size");
  const from =
    options.from === undefined
      ? undefined
      : parseNonnegativeInteger(options.from, "--from");
  const to =
    options.to === undefined
      ? undefined
      : parseNonnegativeInteger(options.to, "--to");
  const only =
    options.only === undefined
      ? undefined
      : parseNonnegativeInteger(options.only, "--only");

  for (const id of [from, to, only]) {
    if (id !== undefined && !phaseIds.has(id)) {
      throw new Error(`Unknown phase ID: ${id}`);
    }
  }

  if (options.reset === true && existsSync(options.stateFile)) {
    rmSync(safeRepoPath(options.stateFile, "--state-file"), { force: true });
  }

  let state = loadState(options.stateFile);
  const selectedPhases = phases.filter((phase) => {
    if (only !== undefined) {
      return phase.id === only;
    }

    if (from !== undefined && phase.id < from) {
      return false;
    }

    if (to !== undefined && phase.id > to) {
      return false;
    }

    return true;
  });

  const pendingPhases =
    only === undefined
      ? selectedPhases.filter(
          (phase) =>
            !state.completed.includes(phase.id) &&
            !state.failed.includes(phase.id),
        )
      : selectedPhases;

  if (pendingPhases.length === 0) {
    console.log(
      chalk.green("All selected Sidecar phases are already complete."),
    );
    return;
  }

  console.log(
    chalk.bold(
      `Running ${pendingPhases.length} phase(s) in batches of ${batchSize}`,
    ),
  );
  console.log();

  let index = 0;
  let hadFailure = false;

  while (index < pendingPhases.length) {
    const batch = pendingPhases.slice(index, index + batchSize);
    index += batch.length;

    console.log(chalk.bold(`Batch ${Math.ceil(index / batchSize)}`));
    console.log();

    for (const phase of batch) {
      printPhase(phase);

      if (options.dryRun === true) {
        continue;
      }

      try {
        await runPhase(phase);
        state = {
          ...state,
          completed: Array.from(new Set([...state.completed, phase.id])).sort(
            (left, right) => left - right,
          ),
          failed: state.failed.filter((id) => id !== phase.id),
          updatedAt: new Date().toISOString(),
        };
        saveState(options.stateFile, state);
        console.log(chalk.green(`Phase ${phase.id} complete`));
        console.log();
      } catch (error) {
        hadFailure = true;
        state = {
          ...state,
          failed: Array.from(new Set([...state.failed, phase.id])).sort(
            (left, right) => left - right,
          ),
          updatedAt: new Date().toISOString(),
        };
        saveState(options.stateFile, state);
        console.error(chalk.red(`Phase ${phase.id} failed`));
        console.error(error instanceof Error ? error.message : String(error));
        console.error();

        if (options.continueOnError !== true) {
          process.exitCode = 1;
          return;
        }
      }
    }
  }

  if (hadFailure) {
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(chalk.red(`Phase runner error: ${message}`));
  process.exitCode = 1;
});
