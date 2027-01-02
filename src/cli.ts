#!/usr/bin/env node
import chalk from "chalk";
import { Command, CommanderError } from "commander";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  resumeSidecarShift,
  runSidecarShift,
} from "./runner.js";
import { loadCheckpoint } from "./state.js";
import {
  findLatestShiftDir,
  openReportInBrowser,
  writeDualMorningReport,
} from "./report/index.js";
import { buildReportBrief, deriveNeedsYouItems } from "./report/model.js";
import type { OracleResult, ShiftState } from "./types.js";
import type { WorkerMode } from "./types.js";
import { runOvernightShift } from "./omega/overnight.js";
import { RunLogger } from "./omega/logger.js";
import { validateStartupModelConfig } from "./proposer/router.js";
import { runCiFixer } from "./ciFixer.js";
import { runPrReview } from "./prReview.js";
import { GhCommentClient } from "./github/comment.js";
import { emitGitHubOutputs } from "./github/status.js";
import { runBenchmark } from "../benchmarks/run.js";
import { runVerify } from "./verify.js";
import { runSidecarDemo } from "./demo.js";
import {
  getCliErrorHints,
  getVerifyOracleHints,
  redactCliDiagnostic,
  writeVerboseDiagnostic,
} from "./cliDiagnostics.js";
import { runInitWizard } from "./onboarding.js";
import { runDoctor } from "./doctor.js";
import { resolveNightPlan, type NightPlan } from "./shiftConfig.js";
import { startMcpServer } from "./mcp.js";
import { undoFix } from "./undo.js";

function loadLocalEnv(): void {
  const envPath = resolve(process.cwd(), ".env");

  if (existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }
}

loadLocalEnv();

const program = new Command();

program
  .name("sidecar")
  .description("AI proposes; deterministic oracles decide.")
  .version("0.1.3")
  .option(
    "--verbose",
    "write redacted CLI error details to .sidecar/logs/sidecar.log",
  );
program.exitOverride();

function verboseRequested(): boolean {
  return program.opts().verbose === true || process.argv.includes("--verbose");
}

function diagnosticCommandName(): string {
  return process.argv.slice(2).find((argument) =>
    program.commands.some((command) => command.name() === argument),
  ) ?? "root";
}

function reportVerboseDiagnostic(error: unknown, exitStatus: number): void {
  if (!verboseRequested()) return;
  const written = writeVerboseDiagnostic(
    error,
    diagnosticCommandName(),
    exitStatus,
    process.cwd(),
    true,
  );
  console.error(chalk.dim(written
    ? "Verbose diagnostics: .sidecar/logs/sidecar.log"
    : "Could not write verbose diagnostics to .sidecar/logs/sidecar.log."));
}

function printGateResult(issueId: string, result: OracleResult): void {
  const mark = result.passed ? chalk.green("✔") : chalk.red("✘");
  const status = result.passed
    ? chalk.green("PASS")
    : chalk.red(result.status.toUpperCase());
  console.log(
    `${mark} ${chalk.bold(result.gate)} ${status} ${chalk.dim(issueId)} ${chalk.dim(result.summary)}`,
  );
}

function reportOpenCommand(): string {
  try {
    const packageJson = JSON.parse(
      readFileSync(resolve(process.cwd(), "package.json"), "utf8"),
    ) as { scripts?: Record<string, string> };

    if (packageJson.scripts?.sidecar !== undefined) {
      return process.platform === "win32"
        ? "npm.cmd run sidecar -- report --open"
        : "npm run sidecar -- report --open";
    }
  } catch {
    return "npx -y @sandip-pathe/sidecar report --open";
  }

  return "npx -y @sandip-pathe/sidecar report --open";
}

function printCompletion(
  processedCount: number,
  markdownPath: string,
  htmlPath: string,
  state?: ShiftState,
): void {
  console.log();
  console.log(chalk.bold("Sidecar shift complete"));
  if (state !== undefined) {
    console.log(buildReportBrief(state));
    const attention = deriveNeedsYouItems(state);
    if (attention.length > 0) {
      console.log(`Needs human attention (${attention.length}):`);
      attention.forEach((item, index) => {
        console.log(`  ${index + 1}. ${item}`);
      });
    }
  }
  console.log(`Processed issues: ${processedCount}`);
  console.log(`Markdown report: ${markdownPath}`);
  console.log(`HTML report: ${htmlPath}`);
  console.log(chalk.dim(`Open it: ${reportOpenCommand()}`));
}

interface LiveShift {
  logger: RunLogger | undefined;
  signal: AbortSignal;
  dispose: () => void;
}

function startLiveShift(options: {
  json: boolean;
  runsDir: string;
}): LiveShift {
  const logger =
    options.json
      ? undefined
      : new RunLogger({
          runsDir: options.runsDir,
          echo: (level, message) => {
            if (level === "WARN") {
              console.warn(chalk.yellow(message));
            } else {
              console.log(message);
            }
          },
        });
  const abortController = new AbortController();
  let interrupted = false;
  let forceQuit: NodeJS.Timeout | undefined;

  const onSignal = (signal: NodeJS.Signals): void => {
    if (interrupted) {
      process.exit(130);
    }

    interrupted = true;
    console.warn(
      chalk.yellow(
        `\n${signal} received — stopping after the current step. Press Ctrl+C again to force quit.`,
      ),
    );
    abortController.abort();
    forceQuit = setTimeout(
      () => {
        console.error(chalk.red("Force-quitting Sidecar after 10 seconds."));
        process.exit(130);
      },
      10_000,
    );
    forceQuit.unref();
  };

  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  return {
    logger,
    signal: abortController.signal,
    dispose: () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      if (forceQuit !== undefined) {
        clearTimeout(forceQuit);
      }
    },
  };
}

function collectOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function parseWorkerMode(value: string | undefined): WorkerMode | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (value === "tirion" || value === "api") {
    return value;
  }

  throw new Error("--worker must be either 'tirion' or 'api'");
}

function assertApiWorkerAllowed(mode: WorkerMode | undefined): void {
  if (mode !== "api") {
    return;
  }

  const allowed =
    process.env.CI === "true" ||
    process.env.CI === "1" ||
    process.env.NODE_ENV === "test" ||
    process.env.SIDECAR_ALLOW_API_WORKER === "1";

  if (!allowed) {
    throw new Error(
      "--worker=api is a CI/unit-test fallback only; use --worker=tirion in production",
    );
  }
}

function parseOptionalPositiveInteger(
  value: string | undefined,
  flagName: string,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${flagName} must be a positive integer`);
  }

  return parsed;
}

function parseShiftNumber(
  value: string,
  flagName: string,
  options: { allowZero?: boolean } = {},
): number {
  const parsed = Number.parseFloat(value);
  const valid =
    Number.isFinite(parsed) &&
    (options.allowZero === true ? parsed >= 0 : parsed > 0);

  if (!valid) {
    throw new Error(
      options.allowZero === true
        ? `${flagName} must be a non-negative number`
        : `${flagName} must be a positive number`,
    );
  }

  return parsed;
}

program
  .command("run")
  .description("Scan a repo, propose fixes, verify them, and write reports")
  .option("--repo <path>", "target repository path", ".")
  .option("--max-issues <count>", "maximum issues to process", "5")
  .option("--dry-run", "scan and checkpoint without proposing changes")
  .option("--model <id>", "Fireworks model ID")
  .option("--test-cmd <command>", "override test command")
  .option("--typecheck-cmd <command>", "override typecheck command")
  .option("--lint-cmd <command>", "override lint command")
  .option("--runs-dir <path>", "runs directory", "runs")
  .option("--until-complete", "process every pending issue until the queue is empty")
  .option("--max-hours <n>", "stop before starting another issue after this many hours")
  .option("--max-cost-usd <n>", "stop before starting another issue after spending this many USD")
  .option("--reserve-usd <n>", "keep this USD amount (or fraction of --max-cost-usd when <= 1) unspent")
  .option("--file <path>", "only process issues in this repo-relative path (repeatable)", collectOption, [])
  .option("--rule <ruleId>", "only process issues with this rule id (repeatable)", collectOption, [])
  .option("--issue-id <id>", "only process these issue ids (repeatable)", collectOption, [])
  .option("--resume", "resume the latest incomplete checkpoint if one exists")
  .option("--worker <mode>", "coding worker mode: tirion or api (api is CI/test only)", "tirion")
  .option("--tirion-bin <path>", "path to the Tirion binary")
  .option("--tirion-timeout-ms <ms>", "Tirion timeout in milliseconds")
  .option("--open-pr", "push each proven fix branch and open/update a GitHub PR via gh (falls back to local-only commit when gh is unavailable)")
  .option("--pr-base <branch>", "base branch for PRs opened with --open-pr", "main")
  .option("--json", "emit machine-readable JSON")
  .action(async (options) => {
    const maxIssues = Number.parseInt(options.maxIssues, 10);

    if (!Number.isFinite(maxIssues) || maxIssues <= 0) {
      throw new Error("--max-issues must be a positive integer");
    }

    const maxHours =
      options.maxHours === undefined
        ? undefined
        : Number.parseFloat(options.maxHours);
    const maxCostUsd =
      options.maxCostUsd === undefined
        ? undefined
        : Number.parseFloat(options.maxCostUsd);
    const reserveUsd =
      options.reserveUsd === undefined
        ? undefined
        : Number.parseFloat(options.reserveUsd);

    if (maxHours !== undefined && (!Number.isFinite(maxHours) || maxHours <= 0)) {
      throw new Error("--max-hours must be a positive number");
    }

    if (
      maxCostUsd !== undefined &&
      (!Number.isFinite(maxCostUsd) || maxCostUsd < 0)
    ) {
      throw new Error("--max-cost-usd must be a non-negative number");
    }

    if (
      reserveUsd !== undefined &&
      (!Number.isFinite(reserveUsd) || reserveUsd < 0)
    ) {
      throw new Error("--reserve-usd must be a non-negative number");
    }

    validateStartupModelConfig({ fallbackModel: options.model });

    const worker = parseWorkerMode(options.worker);
    assertApiWorkerAllowed(worker);
    const tirionTimeoutMs = parseOptionalPositiveInteger(
      options.tirionTimeoutMs,
      "--tirion-timeout-ms",
    );

    const jsonOutput = options.json === true;
    const live = startLiveShift({ json: jsonOutput, runsDir: options.runsDir });

    if (!jsonOutput) {
      console.log(
        chalk.dim(
          "Starting shift — live events below. Press Ctrl+C to stop cleanly.",
        ),
      );
    }

    let result: Awaited<ReturnType<typeof runSidecarShift>>;

    try {
      result = await runSidecarShift({
        repoPath: resolve(options.repo),
        runsDir: options.runsDir,
        maxIssues,
        dryRun: options.dryRun === true,
        model: options.model,
        testCommand: options.testCmd,
        typecheckCommand: options.typecheckCmd,
        lintCommand: options.lintCmd,
        untilComplete: options.untilComplete === true,
        maxHours,
        maxCostUsd,
        reserveUsd,
        fileFilters: options.file,
        ruleFilters: options.rule,
        issueIdFilters: options.issueId,
        resume: options.resume === true,
        worker,
        tirionBin: options.tirionBin,
        tirionTimeoutMs,
        openPr: options.openPr === true,
        prBaseBranch: options.prBase,
        onGateResult: jsonOutput ? undefined : printGateResult,
        signal: live.signal,
        ...(live.logger === undefined ? {} : { logger: live.logger }),
      });
    } finally {
      live.dispose();
    }

    if (jsonOutput) {
      console.log(
        JSON.stringify(
          {
            runDir: result.runDir,
            processedCount: result.processedCount,
            markdownPath: result.markdownPath,
            htmlPath: result.htmlPath,
            shiftId: result.state.shiftId,
            totals: result.state.totals,
            fixedBranches: result.state.fixedBranches,
            quarantined: result.state.quarantined,
            slopCaught: result.state.slopCaught,
            sonar: result.state.sonar ?? null,
            checkpointPath:
              "checkpointPath" in result ? result.checkpointPath : null,
            logPaths: result.state.logPaths ?? null,
          },
          null,
          2,
        ),
      );
    } else {
      printCompletion(
        result.processedCount,
        result.markdownPath,
        result.htmlPath,
        result.state,
      );
    }
  });

program
  .command("resume")
  .description("Resume a checkpointed Sidecar shift")
  .option("--shift <shiftId>", "shift ID to resume (defaults to the latest incomplete checkpoint)")
  .option("--repo <path>", "target repository path", ".")
  .option("--max-issues <count>", "maximum additional issues to process", "5")
  .option("--model <id>", "Fireworks model ID")
  .option("--test-cmd <command>", "override test command")
  .option("--typecheck-cmd <command>", "override typecheck command")
  .option("--lint-cmd <command>", "override lint command")
  .option("--runs-dir <path>", "runs directory", "runs")
  .option("--until-complete", "resume until every pending issue is complete")
  .option("--max-hours <n>", "stop before starting another issue after this many hours")
  .option("--max-cost-usd <n>", "stop before starting another issue after spending this many USD")
  .option("--reserve-usd <n>", "keep this USD amount (or fraction of --max-cost-usd when <= 1) unspent")
  .option("--file <path>", "only process issues in this repo-relative path (repeatable)", collectOption, [])
  .option("--rule <ruleId>", "only process issues with this rule id (repeatable)", collectOption, [])
  .option("--issue-id <id>", "only process these issue ids (repeatable)", collectOption, [])
  .option("--worker <mode>", "coding worker mode: tirion or api (api is CI/test only)")
  .option("--tirion-bin <path>", "path to the Tirion binary")
  .option("--tirion-timeout-ms <ms>", "Tirion timeout in milliseconds")
  .option("--json", "emit machine-readable JSON")
  .action(async (options) => {
    const runsDir = options.runsDir;
    const shiftId = options.shift;

    const maxIssues = Number.parseInt(options.maxIssues, 10);

    if (!Number.isFinite(maxIssues) || maxIssues <= 0) {
      throw new Error("--max-issues must be a positive integer");
    }

    const maxHours =
      options.maxHours === undefined
        ? undefined
        : Number.parseFloat(options.maxHours);
    const maxCostUsd =
      options.maxCostUsd === undefined
        ? undefined
        : Number.parseFloat(options.maxCostUsd);
    const reserveUsd =
      options.reserveUsd === undefined
        ? undefined
        : Number.parseFloat(options.reserveUsd);

    if (maxHours !== undefined && (!Number.isFinite(maxHours) || maxHours <= 0)) {
      throw new Error("--max-hours must be a positive number");
    }

    if (
      maxCostUsd !== undefined &&
      (!Number.isFinite(maxCostUsd) || maxCostUsd < 0)
    ) {
      throw new Error("--max-cost-usd must be a non-negative number");
    }

    if (
      reserveUsd !== undefined &&
      (!Number.isFinite(reserveUsd) || reserveUsd < 0)
    ) {
      throw new Error("--reserve-usd must be a non-negative number");
    }

    validateStartupModelConfig({ fallbackModel: options.model });

    const worker = parseWorkerMode(options.worker);
    assertApiWorkerAllowed(worker);
    const tirionTimeoutMs = parseOptionalPositiveInteger(
      options.tirionTimeoutMs,
      "--tirion-timeout-ms",
    );

    const jsonOutput = options.json === true;
    const live = startLiveShift({ json: jsonOutput, runsDir });

    if (!jsonOutput) {
      console.log(
        chalk.dim(
          "Resuming shift — live events below. Press Ctrl+C to stop cleanly.",
        ),
      );
    }

    let result: Awaited<ReturnType<typeof resumeSidecarShift>>;

    try {
      result = await resumeSidecarShift({
        repoPath: resolve(options.repo),
        runsDir,
        shiftId,
        maxIssues,
        model: options.model,
        testCommand: options.testCmd,
        typecheckCommand: options.typecheckCmd,
        lintCommand: options.lintCmd,
        untilComplete: options.untilComplete === true,
        maxHours,
        maxCostUsd,
        reserveUsd,
        fileFilters: options.file,
        ruleFilters: options.rule,
        issueIdFilters: options.issueId,
        worker,
        tirionBin: options.tirionBin,
        tirionTimeoutMs,
        onGateResult: jsonOutput ? undefined : printGateResult,
        signal: live.signal,
        ...(live.logger === undefined ? {} : { logger: live.logger }),
      });
    } finally {
      live.dispose();
    }

    if (options.json === true) {
      console.log(
        JSON.stringify(
          {
            runDir: result.runDir,
            processedCount: result.processedCount,
            markdownPath: result.markdownPath,
            htmlPath: result.htmlPath,
            shiftId: result.state.shiftId,
            crashRecovery: result.state.crashRecovery ?? [],
            fixedBranches: result.state.fixedBranches,
            quarantined: result.state.quarantined,
          },
          null,
          2,
        ),
      );
    } else {
      printCompletion(
        result.processedCount,
        result.markdownPath,
        result.htmlPath,
        result.state,
      );
    }
  });

interface OvernightCommandOptions {
  repo: string;
  hours?: string | undefined;
  intervalMin: string;
  maxCycles?: string | undefined;
  maxCostUsd?: string | undefined;
  reserveUsd?: string | undefined;
  maxIssues: string;
  untilComplete?: boolean | undefined;
  worker?: string | undefined;
  model?: string | undefined;
  tirionBin?: string | undefined;
  tirionTimeoutMs?: string | undefined;
  testCmd?: string | undefined;
  typecheckCmd?: string | undefined;
  lintCmd?: string | undefined;
  runsDir: string;
  openPr?: boolean | undefined;
  prBase: string;
  json?: boolean | undefined;
}

function printNightPlan(plan: NightPlan, openPr: boolean): void {
  const reserveLabel =
    plan.reserveUsd <= 1
      ? `${Math.round(plan.reserveUsd * 100)}% of budget`
      : `$${plan.reserveUsd}`;

  console.log(chalk.bold("Tonight's plan"));
  console.log(`  Window: ${plan.hours}h (${plan.sources.hours})`);
  console.log(`  Budget: $${plan.maxCostUsd} (${plan.sources.maxCostUsd})`);
  console.log(
    `  Reserve for your own session: ${reserveLabel} (${plan.sources.reserveUsd})`,
  );
  console.log(`  Worker: ${plan.worker} (${plan.sources.worker})`);
  console.log(
    `  PRs: ${openPr ? "optional GitHub PRs via gh" : "local commits only (add --open-pr for optional PRs)"}`,
  );

  if (!plan.shiftConfigFound) {
    console.log(
      chalk.dim(
        "  No .sidecar/config/shift.md yet — run `sidecar init` to save your own limits.",
      ),
    );
  }
}

async function executeOvernightShift(
  options: OvernightCommandOptions,
): Promise<void> {
  const repoPath = resolve(options.repo);
  // Every nightly limit resolves flag > env > config > default (6h, $5, 20%).
  const plan = resolveNightPlan({
    repoPath,
    hours: options.hours,
    maxCostUsd: options.maxCostUsd,
    reserveUsd: options.reserveUsd,
    worker: options.worker,
  });
  const intervalMin = Number.parseFloat(options.intervalMin);
  const maxIssues = Number.parseInt(options.maxIssues, 10);
  const maxCycles = parseOptionalPositiveInteger(
    options.maxCycles,
    "--max-cycles",
  );
  const tirionTimeoutMs = parseOptionalPositiveInteger(
    options.tirionTimeoutMs,
    "--tirion-timeout-ms",
  );

  if (!Number.isFinite(intervalMin) || intervalMin < 0) {
    throw new Error("--interval-min must be a non-negative number");
  }

  if (!Number.isFinite(maxIssues) || maxIssues <= 0) {
    throw new Error("--max-issues must be a positive integer");
  }

  const worker = plan.worker;
  assertApiWorkerAllowed(worker);
  validateStartupModelConfig({ fallbackModel: options.model });

  if (options.json !== true) {
    printNightPlan(plan, options.openPr === true);
    console.log(
      chalk.dim(
        "Starting shift — live events below. Press Ctrl+C to stop cleanly.",
      ),
    );
  }

  const live = startLiveShift({
    json: options.json === true,
    runsDir: options.runsDir,
  });

  let result: Awaited<ReturnType<typeof runOvernightShift>>;

  try {
    result = await runOvernightShift({
      repoPath,
      runsDir: options.runsDir,
      hours: plan.hours,
      intervalMin,
      maxCycles,
      maxIssues,
      maxCostUsd: plan.maxCostUsd,
      reserveUsd: plan.reserveUsd,
      untilComplete: options.untilComplete === true,
      worker,
      model: options.model,
      tirionBin: options.tirionBin,
      tirionTimeoutMs,
      testCommand: options.testCmd,
      typecheckCommand: options.typecheckCmd,
      lintCommand: options.lintCmd,
      openPr: options.openPr === true,
      prBaseBranch: options.prBase,
      onGateResult: options.json === true ? undefined : printGateResult,
      signal: live.signal,
      ...(live.logger === undefined ? {} : { logger: live.logger }),
    });
  } finally {
    live.dispose();
  }

  if (options.json === true) {
    console.log(
      JSON.stringify(
        {
          cyclesRun: result.cyclesRun,
          shiftId: result.state.shiftId,
          fixedBranches: result.state.fixedBranches,
          quarantined: result.state.quarantined,
          sonar: result.state.sonar ?? null,
          report: result.report,
          latestReport: result.latestReport,
          logPaths: result.logPaths,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(`Overnight shift complete (${result.cyclesRun} cycle(s))`);
    console.log(buildReportBrief(result.state));
    const attention = deriveNeedsYouItems(result.state);
    if (attention.length > 0) {
      console.log(`Needs human attention (${attention.length}):`);
      attention.forEach((item, index) => {
        console.log(`  ${index + 1}. ${item}`);
      });
    }
    console.log(`Human log: ${result.logPaths.human}`);
    console.log(`JSONL log: ${result.logPaths.jsonl}`);
    console.log(`Markdown report: ${result.report.markdownPath}`);
    console.log(`HTML report: ${result.report.htmlPath}`);
    console.log(chalk.dim(`Open it: ${reportOpenCommand()}`));
  }
}

program
  .command("overnight")
  .description("Run optional continuous model-assisted Sidecar cycles with structured logs")
  .option("--repo <path>", "target repository path", ".")
  .option("--hours <n>", "shift duration in hours (flag > env > config > 6h default)")
  .option("--interval-min <m>", "poll interval in minutes", "15")
  .option("--max-cycles <n>", "maximum number of cycles (useful for smoke tests)")
  .option("--max-cost-usd <n>", "per-cycle USD budget cap (flag > env > config > $5 default)")
  .option("--reserve-usd <n>", "keep this USD amount (or fraction when <= 1) unspent")
  .option("--max-issues <count>", "maximum issues per cycle", "5")
  .option("--until-complete", "process every pending issue in each cycle")
  .option("--worker <mode>", "coding worker mode: tirion or api (api is CI/test only; default: config or tirion)")
  .option("--model <id>", "Fireworks model ID for API fallback")
  .option("--tirion-bin <path>", "path to the Tirion binary")
  .option("--tirion-timeout-ms <ms>", "Tirion timeout in milliseconds")
  .option("--test-cmd <command>", "override test command")
  .option("--typecheck-cmd <command>", "override typecheck command")
  .option("--lint-cmd <command>", "override lint command")
  .option("--runs-dir <path>", "runs directory", "runs")
  .option("--open-pr", "optional: push each proven fix branch and open/update a GitHub PR via gh (falls back to local-only commit when gh is unavailable)")
  .option("--pr-base <branch>", "base branch for PRs opened with --open-pr", "main")
  .option("--json", "emit machine-readable JSON")
  .action(async (options) => {
    await executeOvernightShift(options);
  });

program
  .command("night")
  .description(
    "Run tonight's bounded Sidecar shift using your onboarding config (flag > env > config > defaults)",
  )
  .option("--repo <path>", "target repository path", ".")
  .option("--hours <n>", "override tonight's max window in hours")
  .option("--interval-min <m>", "poll interval in minutes", "15")
  .option("--max-cycles <n>", "maximum number of cycles (useful for smoke tests)")
  .option("--max-cost-usd <n>", "override tonight's max budget in USD")
  .option("--reserve-usd <n>", "override tonight's reserve (USD, or fraction when <= 1)")
  .option("--max-issues <count>", "maximum issues per cycle", "5")
  .option("--until-complete", "process every pending issue in each cycle")
  .option("--worker <mode>", "coding worker mode: tirion or api (api is CI/test only)")
  .option("--model <id>", "Fireworks model ID for API fallback")
  .option("--tirion-bin <path>", "path to the Tirion binary")
  .option("--tirion-timeout-ms <ms>", "Tirion timeout in milliseconds")
  .option("--test-cmd <command>", "override test command")
  .option("--typecheck-cmd <command>", "override typecheck command")
  .option("--lint-cmd <command>", "override lint command")
  .option("--runs-dir <path>", "runs directory", "runs")
  .option("--open-pr", "optional showcase: push proven branches and open/update GitHub PRs via gh")
  .option("--pr-base <branch>", "base branch for PRs opened with --open-pr", "main")
  .option("--json", "emit machine-readable JSON")
  .action(async (options) => {
    await executeOvernightShift(options);
  });

program
  .command("report")
  .description("Regenerate the dual Morning Report (defaults to the latest shift)")
  .option("--shift <shiftId>", "shift ID to report (defaults to the latest shift in --runs-dir)")
  .option("--runs-dir <path>", "runs directory", "runs")
  .option("--open", "open the HTML report in your default browser")
  .option("--json", "emit machine-readable JSON")
  .action((options) => {
    const runsDir = resolve(options.runsDir);
    const shiftId = options.shift as string | undefined;

    const runDir =
      shiftId === undefined
        ? findLatestShiftDir(runsDir)
        : resolve(runsDir, shiftId);

    if (runDir === null) {
      throw new Error(
        shiftId === undefined
          ? `No Sidecar checkpoint found under ${runsDir} — run a shift first or pass --shift <shiftId>`
          : `No Sidecar checkpoint found for shift ${shiftId}`,
      );
    }

    const state = loadCheckpoint(runDir);

    if (state === null) {
      throw new Error(`No Sidecar checkpoint found for ${runDir}`);
    }

    const report = writeDualMorningReport(runDir, state);
    const opened =
      options.open === true && openReportInBrowser(report.htmlPath);

    if (options.open === true && !opened) {
      console.log(chalk.yellow(`Could not open a browser; open ${report.htmlPath} manually`));
    }

    if (options.json === true) {
      console.log(
        JSON.stringify(
          {
            shiftId: state.shiftId,
            markdownPath: report.markdownPath,
            htmlPath: report.htmlPath,
            opened,
          },
          null,
          2,
        ),
      );
    } else {
      printCompletion(0, report.markdownPath, report.htmlPath, state);
    }
  });

program
  .command("undo [target]")
  .description("Undo a Sidecar fix by deleting its branch or reverting its commit")
  .option("--repo <path>", "target repository path", ".")
  .option("--runs-dir <path>", "runs directory (defaults to <repo>/runs)")
  .option("--shift <shiftId>", "shift ID that produced the fix (defaults to latest)")
  .option("--branch <branch>", "Sidecar branch to undo")
  .option("--issue <issueId>", "issue ID to undo")
  .option("--revert", "revert the commit on the current branch instead of deleting the branch")
  .option("--json", "emit machine-readable JSON")
  .action(async (target, options) => {
    const result = await undoFix({
      repoPath: resolve(options.repo),
      runsDir:
        options.runsDir === undefined ? undefined : resolve(options.runsDir),
      target: options.branch ?? options.issue ?? target,
      shiftId: options.shift,
      revert: options.revert === true,
    });
    if (options.json === true) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(result.message);
    if (result.report !== undefined) {
      console.log(`Markdown report: ${result.report.markdownPath}`);
      console.log(`HTML report: ${result.report.htmlPath}`);
    }
  });

program
  .command("review")
  .description("Verify a pull request, update the living dashboard, and emit three status signals")
  .option("--repo <path>", "target repository path", ".")
  .option("--pr <number>", "pull request number")
  .option("--repository <owner/name>", "GitHub repository in owner/name format")
  .option("--base-ref <ref>", "base ref for the pull request diff", "origin/main")
  .option("--default-branch <name>", "default branch used for governance policy", "main")
  .option("--test-cmd <command>", "override test command")
  .option("--typecheck-cmd <command>", "override typecheck command")
  .option("--lint-cmd <command>", "override lint command")
  .option("--json", "emit machine-readable JSON")
  .action(async (options) => {
    const prNumber =
      options.pr === undefined
        ? undefined
        : Number.parseInt(options.pr, 10);

    if (prNumber !== undefined && (!Number.isFinite(prNumber) || prNumber <= 0)) {
      throw new Error("--pr must be a positive integer");
    }

    const repository =
      options.repository ?? process.env.GITHUB_REPOSITORY ?? undefined;
    const commentClient =
      prNumber !== undefined && repository !== undefined
        ? new GhCommentClient({ repository })
        : undefined;

    const result = await runPrReview({
      repoPath: resolve(options.repo),
      baseRef: options.baseRef,
      defaultBranch: options.defaultBranch,
      prNumber,
      repository,
      commentClient,
      testCommand: options.testCmd,
      typecheckCommand: options.typecheckCmd,
      lintCommand: options.lintCmd,
    });

    if (options.json === true) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Processed: ${result.processed ? "pass" : "infra_error"}`);
      console.log(`Review verdict: ${result.statusOutputs.reviewVerdict}`);
      console.log(
        `Auto-merge eligible: ${result.statusOutputs.autoMergeEligible ? "true" : "false"}`,
      );
      console.log(`Summary: ${result.summary}`);
    }

    if (!result.processed) {
      process.exitCode = 1;
    }
  });

program
  .command("ci-fix")
  .description("Diagnose a failing CI run, filter flakes, propose a verified fix, and push it safely")
  .option("--repo <path>", "target repository path", ".")
  .option("--log-file <path>", "path to failing CI logs")
  .option("--pr <number>", "pull request number for the living dashboard")
  .option("--repository <owner/name>", "GitHub repository in owner/name format")
  .option("--test-cmd <command>", "override test command")
  .option("--typecheck-cmd <command>", "override typecheck command")
  .option("--lint-cmd <command>", "override lint command")
  .option("--allow-human-head", "allow Sidecar to run when the latest commit is human-authored")
  .option("--max-sidecar-commits <count>", "maximum consecutive Sidecar commits", "2")
  .option("--default-branch <name>", "default branch that Sidecar must never push to", "main")
  .option("--json", "emit machine-readable JSON")
  .action(async (options) => {
    const maxSidecarCommits = Number.parseInt(
      options.maxSidecarCommits,
      10,
    );

    if (
      !Number.isFinite(maxSidecarCommits) ||
      maxSidecarCommits <= 0
    ) {
      throw new Error("--max-sidecar-commits must be a positive integer");
    }

    const prNumber =
      options.pr === undefined
        ? undefined
        : Number.parseInt(options.pr, 10);

    if (prNumber !== undefined && (!Number.isFinite(prNumber) || prNumber <= 0)) {
      throw new Error("--pr must be a positive integer");
    }

    const repository =
      options.repository ?? process.env.GITHUB_REPOSITORY ?? undefined;
    const commentClient =
      prNumber !== undefined && repository !== undefined
        ? new GhCommentClient({ repository })
        : undefined;

    const result = await runCiFixer({
      repoPath: resolve(options.repo),
      logFile: options.logFile,
      testCommand: options.testCmd,
      typecheckCommand: options.typecheckCmd,
      lintCommand: options.lintCmd,
      allowHumanHead: options.allowHumanHead === true,
      maxSidecarCommits,
      defaultBranch: options.defaultBranch,
      prNumber,
      repository,
      commentClient,
    });

    if (options.json === true) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`CI fix status: ${result.status}`);
      console.log(`Reason: ${result.reason}`);
      emitGitHubOutputs(result.statusOutputs);

      if (result.commitSha !== undefined) {
        console.log(`Commit: ${result.commitSha}`);
      }
    }

    if (
      result.status !== "fixed" &&
      result.status !== "flaky" &&
      result.status !== "no_failures"
    ) {
      process.exitCode = 1;
    }
  });

program
  .command("verify")
  .description("Run all five deterministic oracles against the current diff")
  .option("--repo <path>", "target repository path", ".")
  .option("--base-ref <ref>", "git ref to diff against (defaults to origin/main, main, then HEAD)")
  .option("--test-cmd <command>", "override test command")
  .option("--typecheck-cmd <command>", "override typecheck command")
  .option("--lint-cmd <command>", "override lint command")
  .option("--timeout-ms <ms>", "per-oracle timeout in milliseconds")
  .option("--json", "emit machine-readable JSON")
  .action(async (options) => {
    const timeoutMs =
      options.timeoutMs === undefined
        ? undefined
        : Number.parseInt(options.timeoutMs, 10);

    if (
      timeoutMs !== undefined &&
      (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    ) {
      throw new Error("--timeout-ms must be a positive integer");
    }

    const result = await runVerify({
      repoPath: resolve(options.repo),
      baseRef: options.baseRef,
      testCommand: options.testCmd,
      typecheckCommand: options.typecheckCmd,
      lintCommand: options.lintCmd,
      timeoutMs,
    });

    if (options.json === true) {
      const safeResult = result.error === undefined
        ? result
        : { ...result, error: redactCliDiagnostic(result.error) };
      console.log(JSON.stringify(safeResult, null, 2));
    } else {
      for (const oracle of result.oracles) {
        printGateResult("verify", oracle);
      }

      console.log(
        `Sidecar verify: ${result.status} (${result.summary.passed}/${result.summary.total} oracles passed)`,
      );
      console.log(`Base ref: ${result.baseRef}`);
      console.log(`Changed files: ${result.changedFiles.length}`);

      if (result.error !== undefined) {
        console.log(`Error: ${redactCliDiagnostic(result.error)}`);
      }
    }

    if (result.error !== undefined) {
      for (const hint of getCliErrorHints(new Error(result.error), "verify")) {
        console.error(chalk.dim(`Hint: ${hint}`));
      }
    }
    for (const hint of getVerifyOracleHints(result.oracles)) {
      console.error(chalk.dim(`Hint: ${hint}`));
    }

    process.exitCode = result.exitCode;
    if (result.exitCode === 2) {
      reportVerboseDiagnostic(
        new Error(result.error ?? "Verification could not run."),
        result.exitCode,
      );
    }
  });

program
  .command("demo")
  .description("Catch a deterministic issue in an isolated bundled fixture")
  .action(async () => {
    const result = await runSidecarDemo();
    if (result.caught && result.finding !== undefined) {
      console.log(chalk.green("Demo caught the intentionally bad fixture."));
      console.log(
        `${result.finding.filePath}:${result.finding.line}: ${result.finding.message}`,
      );
      console.log(chalk.dim("No API key needed; your repository is unchanged."));
      return;
    }

    console.error(chalk.red("Demo failed: the expected issue was not caught."));
    for (const finding of result.findings) {
      console.error(`${finding.filePath}:${finding.line}: ${finding.message}`);
    }
    process.exitCode = 1;
  });

program
  .command("init")
  .description("Set up keyless verification; optionally configure model-assisted night runs")
  .option("--repo <path>", "target repository path", ".")
  .option("--night", "opt in to model-assisted night-run configuration")
  .option("--hours <n>", "max window in hours; also opts in to night-run configuration")
  .option("--max-cost-usd <n>", "max night-run budget in USD; also opts in to night-run configuration")
  .option("--reserve-usd <n>", "reserve for your own session (USD, or fraction like 0.2)")
  .option("--worker <mode>", "night-run worker: tirion or api (api is CI/test only)")
  .option("--webhook <url>", "optional night-run report webhook URL (Discord/Slack)")
  .option("--yes", "non-interactive: configure only what was explicitly requested; never prompts")
  .option("--hook", "install a .git/hooks/pre-push hook that runs `sidecar verify`")
  .option("--mcp", "detect the agent and write its MCP config (.mcp.json / .cursor/mcp.json / .vscode/mcp.json)")
  .option("--mcp-agent <agent>", "override MCP config detection: claude, cursor, or vscode")
  .option("--json", "emit machine-readable JSON")
  .action(async (options) => {
    if (options.mcpAgent !== undefined && !['claude', 'cursor', 'vscode'].includes(options.mcpAgent)) {
      throw new Error("--mcp-agent must be claude, cursor, or vscode");
    }

    const interactive = options.yes !== true && process.stdin.isTTY === true;
    const result = await runInitWizard({
      repoPath: resolve(options.repo),
      interactive,
      night: options.night === true,
      hours:
        options.hours === undefined
          ? undefined
          : parseShiftNumber(options.hours, "--hours"),
      maxCostUsd:
        options.maxCostUsd === undefined
          ? undefined
          : parseShiftNumber(options.maxCostUsd, "--max-cost-usd", { allowZero: true }),
      reserveUsd:
        options.reserveUsd === undefined
          ? undefined
          : parseShiftNumber(options.reserveUsd, "--reserve-usd", { allowZero: true }),
      worker: parseWorkerMode(options.worker),
      webhookUrl: options.webhook,
      hook: options.hook === true,
      mcp: options.mcp === true,
      mcpAgent: options.mcpAgent,
    });

    if (options.json === true) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log("Sidecar init complete");

      if (result.nightConfigured && !interactive) {
        console.log(
          `Optional night-run plan: window ${result.plan.maxWindowHours}h, budget $${result.plan.maxBudgetUsd}, reserve ${result.plan.reserveUsd}, worker ${result.plan.worker}${result.usedDefaultsOnly ? " (defaults; pass flags to change)" : ""}`,
        );
      } else if (!result.nightConfigured) {
        console.log("Optional night runs are not configured. Use `sidecar init --night` to opt in.");
      }

      for (const filePath of result.created) {
        console.log(`created ${filePath}`);
      }

      for (const filePath of result.skipped) {
        console.log(`skipped ${filePath} (already exists)`);
      }

      if (result.agentsUpdated && !result.agentsCreated) {
        console.log("updated AGENTS.md with a Verify with Sidecar section");
      }

      if (result.gitignoreUpdated && !result.created.includes(".gitignore")) {
        console.log(
          "updated .gitignore with Sidecar runtime entries (runs/, .sidecar/state/, .sidecar/memory/, .sidecar/logs/)",
        );
      }

      if (result.hookInstalled) {
        console.log(`installed ${result.hookPath} (runs sidecar verify before push)`);
      } else if (options.hook === true) {
        console.log(
          result.hookPath === null
            ? "no .git directory found — pre-push hook not installed"
            : `kept existing ${result.hookPath}`,
        );
      }

      if (result.mcpAction === "created") {
        console.log(`created ${result.mcpConfigPath} for ${result.mcpAgent}`);
      } else if (result.mcpAction === "updated") {
        console.log(`updated ${result.mcpConfigPath} with the sidecar server`);
      } else if (result.mcpAction === "skipped") {
        console.log(`skipped ${result.mcpConfigPath} (sidecar already configured)`);
      }
    }
  });

program
  .command("doctor")
  .description("Check node, gh, tirion, model keys, and Sidecar config (never prints secret values)")
  .option("--repo <path>", "target repository path", ".")
  .option("--json", "emit machine-readable JSON")
  .action((options) => {
    const result = runDoctor({ repoPath: resolve(options.repo) });

    if (options.json === true) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(chalk.bold("Sidecar doctor"));

      for (const check of result.checks) {
        const mark =
          check.status === "pass"
            ? chalk.green("✔")
            : check.status === "warn"
              ? chalk.yellow("!")
              : chalk.red("✘");
        console.log(`${mark} ${check.name}: ${check.detail}`);
      }

      console.log(
        result.ok
          ? chalk.green("Sidecar is ready")
          : chalk.red("Sidecar is not ready — fix the ✘ items above"),
      );
    }

    process.exitCode = result.ok ? 0 : 1;
  });

program
  .command("mcp")
  .description("Start the Sidecar MCP stdio JSON-RPC server")
  .option("--repo <path>", "default repository path", ".")
  .action(async (options) => {
    await startMcpServer({ repoPath: resolve(options.repo) });
  });

program
  .command("benchmark")
  .description("Run the Sidecar vs regular coding agent ablation benchmark")
  .option("--mock", "run the deterministic mock benchmark")
  .option("--live", "run the benchmark with the configured Fireworks model")
  .option("--model <id>", "Fireworks model ID")
  .option("--runs-dir <path>", "runs directory", "runs")
  .action(async (options) => {
    const mode = options.live === true ? "live" : "mock";
    const result = await runBenchmark({
      mode,
      runsDir: options.runsDir,
      model: options.model,
    });

    console.log(result.markdown);
    console.log(`Summary JSON: ${result.jsonPath}`);
    console.log(`Summary Markdown: ${result.markdownPath}`);
  });

program.parseAsync(process.argv).catch((error: unknown) => {
  if (error instanceof CommanderError && error.exitCode === 0) {
    process.exitCode = 0;
    return;
  }
  const command = diagnosticCommandName();
  const message = error instanceof Error ? error.message : String(error);
  const helpCommand = command === "root" ? "sidecar --help" : `sidecar ${command} --help`;
  console.error(chalk.red(`Sidecar error: ${redactCliDiagnostic(message)}`));
  console.error(chalk.dim(`Run \`${helpCommand}\` or \`sidecar doctor --repo .\` to troubleshoot.`));
  for (const hint of getCliErrorHints(error, command)) {
    console.error(chalk.dim(`Hint: ${hint}`));
  }
  reportVerboseDiagnostic(error, 2);
  process.exitCode = 2;
});
