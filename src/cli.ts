#!/usr/bin/env node
import chalk from "chalk";
import { Command } from "commander";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  resumeSidecarShift,
  runSidecarShift,
} from "./runner.js";
import { loadCheckpoint } from "./state.js";
import { writeDualMorningReport } from "./report/index.js";
import type { OracleResult } from "./types.js";
import { runBenchmark } from "../benchmarks/run.js";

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
  .version("0.1.0");

function printGateResult(issueId: string, result: OracleResult): void {
  const mark = result.passed ? chalk.green("✔") : chalk.red("✘");
  const status = result.passed
    ? chalk.green("PASS")
    : chalk.red(result.status.toUpperCase());
  console.log(
    `${mark} ${chalk.bold(result.gate)} ${status} ${chalk.dim(issueId)} ${chalk.dim(result.summary)}`,
  );
}

function printCompletion(
  processedCount: number,
  markdownPath: string,
  htmlPath: string,
): void {
  console.log();
  console.log(chalk.bold("Sidecar shift complete"));
  console.log(`Processed issues: ${processedCount}`);
  console.log(`Markdown report: ${markdownPath}`);
  console.log(`HTML report: ${htmlPath}`);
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
  .action(async (options) => {
    const maxIssues = Number.parseInt(options.maxIssues, 10);

    if (!Number.isFinite(maxIssues) || maxIssues <= 0) {
      throw new Error("--max-issues must be a positive integer");
    }

    const result = await runSidecarShift({
      repoPath: resolve(options.repo),
      runsDir: options.runsDir,
      maxIssues,
      dryRun: options.dryRun === true,
      model: options.model,
      testCommand: options.testCmd,
      typecheckCommand: options.typecheckCmd,
      lintCommand: options.lintCmd,
      onGateResult: printGateResult,
    });

    printCompletion(
      result.processedCount,
      result.markdownPath,
      result.htmlPath,
    );
  });

program
  .command("resume")
  .description("Resume a checkpointed Sidecar shift")
  .requiredOption("--shift <shiftId>", "shift ID to resume")
  .option("--max-issues <count>", "maximum additional issues to process", "5")
  .option("--model <id>", "Fireworks model ID")
  .option("--test-cmd <command>", "override test command")
  .option("--typecheck-cmd <command>", "override typecheck command")
  .option("--lint-cmd <command>", "override lint command")
  .option("--runs-dir <path>", "runs directory", "runs")
  .action(async (options) => {
    const runsDir = options.runsDir;
    const shiftId = options.shift;
    const checkpoint = loadCheckpoint(resolve(runsDir, shiftId));

    if (checkpoint === null) {
      throw new Error(`No Sidecar checkpoint found for shift ${shiftId}`);
    }

    const maxIssues = Number.parseInt(options.maxIssues, 10);

    if (!Number.isFinite(maxIssues) || maxIssues <= 0) {
      throw new Error("--max-issues must be a positive integer");
    }

    const result = await resumeSidecarShift({
      repoPath: checkpoint.repoPath,
      runsDir,
      shiftId,
      maxIssues,
      model: options.model,
      testCommand: options.testCmd,
      typecheckCommand: options.typecheckCmd,
      lintCommand: options.lintCmd,
      onGateResult: printGateResult,
    });

    printCompletion(
      result.processedCount,
      result.markdownPath,
      result.htmlPath,
    );
  });

program
  .command("report")
  .description("Regenerate the dual Morning Report for a completed shift")
  .requiredOption("--shift <shiftId>", "shift ID to report")
  .option("--runs-dir <path>", "runs directory", "runs")
  .action((options) => {
    const runsDir = resolve(options.runsDir);
    const shiftId = options.shift;
    const state = loadCheckpoint(resolve(runsDir, shiftId));

    if (state === null) {
      throw new Error(`No Sidecar checkpoint found for shift ${shiftId}`);
    }

    const report = writeDualMorningReport(resolve(runsDir, shiftId), state);
    printCompletion(0, report.markdownPath, report.htmlPath);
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
  const message = error instanceof Error ? error.message : String(error);
  console.error(chalk.red(`Sidecar error: ${message}`));
  process.exitCode = 1;
});
