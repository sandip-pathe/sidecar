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
import { runCiFixer } from "./ciFixer.js";
import { runPrReview } from "./prReview.js";
import { GhCommentClient } from "./github/comment.js";
import { emitGitHubOutputs } from "./github/status.js";
import { runBenchmark } from "../benchmarks/run.js";
import { runVerify } from "./verify.js";
import { runInit } from "./init.js";
import { startMcpServer } from "./mcp.js";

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
  .version("0.1.3");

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

function collectOption(value: string, previous: string[]): string[] {
  return [...previous, value];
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
  .option("--file <path>", "only process issues in this repo-relative path (repeatable)", collectOption, [])
  .option("--rule <ruleId>", "only process issues with this rule id (repeatable)", collectOption, [])
  .option("--issue-id <id>", "only process these issue ids (repeatable)", collectOption, [])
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

    if (maxHours !== undefined && (!Number.isFinite(maxHours) || maxHours <= 0)) {
      throw new Error("--max-hours must be a positive number");
    }

    if (
      maxCostUsd !== undefined &&
      (!Number.isFinite(maxCostUsd) || maxCostUsd < 0)
    ) {
      throw new Error("--max-cost-usd must be a non-negative number");
    }

    const jsonOutput = options.json === true;
    const result = await runSidecarShift({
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
      fileFilters: options.file,
      ruleFilters: options.rule,
      issueIdFilters: options.issueId,
      onGateResult: jsonOutput ? undefined : printGateResult,
    });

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
      );
    }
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
  .option("--until-complete", "resume until every pending issue is complete")
  .option("--max-hours <n>", "stop before starting another issue after this many hours")
  .option("--max-cost-usd <n>", "stop before starting another issue after spending this many USD")
  .option("--file <path>", "only process issues in this repo-relative path (repeatable)", collectOption, [])
  .option("--rule <ruleId>", "only process issues with this rule id (repeatable)", collectOption, [])
  .option("--issue-id <id>", "only process these issue ids (repeatable)", collectOption, [])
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

    const maxHours =
      options.maxHours === undefined
        ? undefined
        : Number.parseFloat(options.maxHours);
    const maxCostUsd =
      options.maxCostUsd === undefined
        ? undefined
        : Number.parseFloat(options.maxCostUsd);

    if (maxHours !== undefined && (!Number.isFinite(maxHours) || maxHours <= 0)) {
      throw new Error("--max-hours must be a positive number");
    }

    if (
      maxCostUsd !== undefined &&
      (!Number.isFinite(maxCostUsd) || maxCostUsd < 0)
    ) {
      throw new Error("--max-cost-usd must be a non-negative number");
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
      untilComplete: options.untilComplete === true,
      maxHours,
      maxCostUsd,
      fileFilters: options.file,
      ruleFilters: options.rule,
      issueIdFilters: options.issueId,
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
      console.log(JSON.stringify(result, null, 2));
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
        console.log(`Error: ${result.error}`);
      }
    }

    process.exitCode = result.exitCode;
  });

program
  .command("init")
  .description("Create safe Sidecar config defaults, a PR workflow, and an AGENTS.md section")
  .option("--repo <path>", "target repository path", ".")
  .option("--json", "emit machine-readable JSON")
  .action((options) => {
    const result = runInit({ repoPath: resolve(options.repo) });

    if (options.json === true) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log("Sidecar init complete");

      for (const filePath of result.created) {
        console.log(`created ${filePath}`);
      }

      for (const filePath of result.skipped) {
        console.log(`skipped ${filePath} (already exists)`);
      }

      if (result.agentsUpdated && !result.agentsCreated) {
        console.log("updated AGENTS.md with a Verify with Sidecar section");
      }
    }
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
  const message = error instanceof Error ? error.message : String(error);
  console.error(chalk.red(`Sidecar error: ${message}`));
  process.exitCode = 1;
});
