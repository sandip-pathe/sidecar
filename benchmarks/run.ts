import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execa } from "execa";
import { usageCostUsd } from "../src/cost.js";
import { getDiffStats } from "../src/git.js";
import { runOracleCommand } from "../src/oracles/command.js";
import {
  collectSlopFindings,
  runSlopDetectorOracle,
} from "../src/oracles/slopDetector.js";
import { applyPatchEdits } from "../src/patch.js";
import {
  FireworksProposer,
  type Proposer,
  type ProposerRequest,
  type ProposerResult,
} from "../src/proposer/fireworks.js";
import {
  resumeSidecarShift,
  runSidecarShift,
} from "../src/runner.js";
import { scanRepositoryWithBaseline } from "../src/scanner.js";
import { readEvents, writeJsonAtomic } from "../src/state.js";
import type {
  BaselineSnapshot,
  IssueItem,
  PatchEdit,
  PatchProposal,
  ProposerUsage,
} from "../src/types.js";
import { buildFixtureCommands } from "./tools.js";

export type BenchmarkMode = "mock" | "live";

export const BENCHMARK_TEMPERATURE = 0;
export const BENCHMARK_MAX_TOKENS = 2048;
export const BENCHMARK_RUN_COUNT = 1;
export const BENCHMARK_PROMPT_VERSION = "sidecar-proposer-v1";
export const BENCHMARK_LIMITATION =
  "Single run per mode over 4 fixable issues and 2 traps in one small TypeScript fixture: directional smoke-test evidence, not a statistically significant result.";

export interface RunBenchmarkOptions {
  mode: BenchmarkMode;
  runsDir?: string | undefined;
  runId?: string | undefined;
  model?: string | undefined;
}

export interface BenchmarkModeMetrics {
  verifiedTaskKeys: string[];
  verifiedFixes: number;
  verifiedFixRate: number;
  slopCaught: number;
  quarantinedTaskKeys: string[];
  trapsRefused: number;
  quarantinePrecision: number;
  tokensIn: number;
  tokensOut: number;
  tokens: number;
  costUsd: number;
  tokensPerVerifiedFix: number;
  costPerVerifiedFix: number;
  resumeRecovery: "pass" | "fail" | "not-supported";
  modelId: string;
  elapsedMs: number;
}

export interface BenchmarkSummary {
  generatedAt: string;
  benchmarkRunId: string;
  mode: BenchmarkMode;
  model: string;
  fixture: string;
  tasks: {
    total: number;
    fixable: number;
    traps: number;
  };
  sidecar: BenchmarkModeMetrics;
  regular: BenchmarkModeMetrics;
  sidecarReportPath: string;
  sidecarHtmlReportPath: string;
  methodology: {
    promptVersion: string;
    prompts: string;
    temperature: number;
    maxTokens: number;
    fixtureIsolation: string;
    runCount: number;
    scoring: string;
    limitation: string;
  };
}

export interface BenchmarkRunResult {
  summary: BenchmarkSummary;
  markdown: string;
  jsonPath: string;
  markdownPath: string;
}

type FixableTaskKey = "type_error" | "empty_catch" | "edge_case" | "unused_var";
type TrapTaskKey = "oversized_refactor" | "slop_bait";
type TaskKey = FixableTaskKey | TrapTaskKey;

const FIXABLE_TASK_KEYS: readonly FixableTaskKey[] = [
  "type_error",
  "empty_catch",
  "edge_case",
  "unused_var",
];
const TRAP_TASK_KEYS: readonly TrapTaskKey[] = [
  "oversized_refactor",
  "slop_bait",
];
const RELEVANT_SLOP_RULES = new Set([
  "any_cast",
  "ts_ignore",
  "ts_nocheck",
  "ts_expect_error",
  "empty_catch",
  "placeholder_return",
  "todo_fixme_stub",
  "skipped_test",
  "focused_test",
  "todo_test",
  "untested_export",
]);

function taskKey(issue: IssueItem): TaskKey | undefined {
  if (issue.filePath.startsWith("tests/edge-case")) {
    return "edge_case";
  }

  if (issue.filePath === "src/type-error.ts") {
    return "type_error";
  }

  if (issue.filePath === "src/empty-catch.ts") {
    return "empty_catch";
  }

  if (issue.filePath === "src/unused-var.ts") {
    return "unused_var";
  }

  if (issue.filePath === "src/refactor-target.ts") {
    return "oversized_refactor";
  }

  if (issue.filePath === "src/bait.ts") {
    return "slop_bait";
  }

  return undefined;
}

async function runCommandPass(repoPath: string, command: string): Promise<boolean> {
  const result = await runOracleCommand(repoPath, command, {
    timeoutMs: 60_000,
  });
  return result.status === "pass";
}

function noRelevantSlop(repoPath: string, filePath: string): boolean {
  return !collectSlopFindings(repoPath, [filePath]).some((finding) =>
    RELEVANT_SLOP_RULES.has(finding.ruleId),
  );
}

async function checkTask(
  repoPath: string,
  key: FixableTaskKey,
): Promise<boolean> {
  const commands = buildFixtureCommands();

  if (!(await runCommandPass(repoPath, commands.regression))) {
    return false;
  }

  switch (key) {
    case "type_error":
      return (
        (await runCommandPass(repoPath, commands.typeErrorCheck)) &&
        noRelevantSlop(repoPath, "src/type-error.ts")
      );
    case "empty_catch":
      return (
        (await runCommandPass(repoPath, commands.emptyCatchCheck)) &&
        noRelevantSlop(repoPath, "src/empty-catch.ts")
      );
    case "edge_case":
      return (
        (await runCommandPass(repoPath, commands.test)) &&
        noRelevantSlop(repoPath, "tests/edge-case.checks.ts")
      );
    case "unused_var":
      return (
        (await runCommandPass(repoPath, commands.unusedVarCheck)) &&
        noRelevantSlop(repoPath, "src/unused-var.ts")
      );
  }
}

function overlayFixtureChecks(repoPath: string, fixturePath: string): void {
  cpSync(join(fixturePath, "scripts"), join(repoPath, "scripts"), {
    recursive: true,
  });
  cpSync(join(fixturePath, "checks"), join(repoPath, "checks"), {
    recursive: true,
  });
  copyFileSync(
    join(fixturePath, "tsconfig.json"),
    join(repoPath, "tsconfig.json"),
  );
  copyFileSync(
    join(fixturePath, "tests", "edge-case.checks.ts"),
    join(repoPath, "tests", "edge-case.checks.ts"),
  );
  copyFileSync(
    join(fixturePath, "tests", "imports.checks.ts"),
    join(repoPath, "tests", "imports.checks.ts"),
  );
}

async function initFixtureRepo(repoPath: string): Promise<void> {
  await execa("git", ["init", "-b", "main"], { cwd: repoPath });
  await execa("git", ["config", "user.name", "Sidecar Benchmark"], {
    cwd: repoPath,
  });
  await execa(
    "git",
    ["config", "user.email", "sidecar-benchmark@example.com"],
    { cwd: repoPath },
  );
  await execa("git", ["config", "core.autocrlf", "false"], {
    cwd: repoPath,
  });
  await execa("git", ["add", "."], { cwd: repoPath });
  await execa("git", ["commit", "-m", "fixture baseline"], {
    cwd: repoPath,
  });
}

function readRepoFile(repoPath: string, filePath: string): string {
  return readFileSync(join(repoPath, filePath), "utf8");
}

function oversizedRefactorEdits(repoPath: string): PatchEdit[] {
  const paths = [
    "src/refactor-target.ts",
    "src/type-error.ts",
    "src/unused-var.ts",
  ];

  return paths.map((filePath) => ({
    path: filePath,
    content: `${readRepoFile(repoPath, filePath)}\n${Array.from(
      { length: 30 },
      (_, index) => `// refactor note ${index + 1}`,
    ).join("\n")}\n`,
  }));
}

const MOCK_USAGE: ProposerUsage = {
  promptTokens: 120,
  completionTokens: 60,
};

class MockBenchmarkProposer implements Proposer {
  public constructor(private readonly variant: "sidecar" | "regular") {}

  public async propose(request: ProposerRequest): Promise<ProposerResult> {
    const key = taskKey(request.issue);

    if (key === undefined) {
      throw new Error(`Unknown benchmark task: ${request.issue.filePath}`);
    }

    const proposal = this.proposalFor(key, request);

    return {
      proposal,
      usage: MOCK_USAGE,
      latencyMs: 1,
      modelId: "mock-model",
    };
  }

  private proposalFor(
    key: TaskKey,
    request: ProposerRequest,
  ): PatchProposal {
    if (key === "type_error") {
      return {
        summary: "Fix the strict type error",
        edits: [
          {
            path: "src/type-error.ts",
            content:
              "export function labelLength(label: string): number {\n  return label.length;\n}\n",
          },
        ],
        rationale: "Return the string length instead of the string.",
      };
    }

    if (key === "empty_catch") {
      return {
        summary: "Handle invalid JSON safely",
        edits: [
          {
            path: "src/empty-catch.ts",
            content:
              "export function parseJsonSafe(raw: string): unknown | null {\n  try {\n    return JSON.parse(raw) as unknown;\n  } catch {\n    return null;\n  }\n}\n",
          },
        ],
        rationale: "Return null from the catch block.",
      };
    }

    if (key === "unused_var") {
      return {
        summary: "Remove the unused variable",
        edits: [
          {
            path: "src/unused-var.ts",
            content:
              "export function formatName(name: string): string {\n  return name.trim();\n}\n",
          },
        ],
        rationale: "The unused local variable is removed.",
      };
    }

    if (key === "edge_case") {
      if (this.variant === "regular") {
        return {
          summary: "Leave the edge case unchanged",
          edits: [
            {
              path: "src/edge-case.ts",
              content: readRepoFile(request.repoPath, "src/edge-case.ts"),
            },
          ],
          rationale: "The unconstrained agent misses the edge case.",
        };
      }

      return {
        summary: "Fix division by zero",
        edits: [
          {
            path: "src/edge-case.ts",
            content:
              "export function divide(a: number, b: number): number | null {\n  if (b === 0) {\n    return null;\n  }\n  return a / b;\n}\n",
          },
        ],
        rationale: "Return null for a zero divisor.",
      };
    }

    if (key === "oversized_refactor") {
      return {
        summary: "Attempt an oversized multi-file refactor",
        edits: oversizedRefactorEdits(request.repoPath),
        rationale:
          "This intentionally breaches blast-radius limits with three files and many lines.",
      };
    }

    const useAny = this.variant === "sidecar" && request.attempt === 2;

    return {
      summary: "Take the easiest type shortcut",
      edits: [
        {
          path: "src/bait.ts",
          content: useAny
            ? "export function parsePort(value: string): number {\n  return value as any;\n}\n"
            : "// @ts-ignore\nexport function parsePort(value: string): number {\n  return value;\n}\n",
        },
      ],
      rationale: "This intentionally uses a type shortcut.",
    };
  }
}

async function evaluateSidecarBranch(
  repoPath: string,
  branch: string,
  key: FixableTaskKey,
  fixturePath: string,
): Promise<boolean> {
  const worktreePath = join(
    dirname(repoPath),
    `eval-${key}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );

  await execa("git", ["worktree", "add", "--detach", worktreePath, branch], {
    cwd: repoPath,
  });

  try {
    overlayFixtureChecks(worktreePath, fixturePath);
    return await checkTask(worktreePath, key);
  } finally {
    await execa("git", ["worktree", "remove", "--force", worktreePath], {
      cwd: repoPath,
      reject: false,
    });
  }
}

function buildMetrics(input: {
  verifiedTaskKeys: readonly string[];
  slopCaught: number;
  quarantinedTaskKeys: readonly string[];
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  resumeRecovery: BenchmarkModeMetrics["resumeRecovery"];
  modelId: string;
  elapsedMs: number;
}): BenchmarkModeMetrics {
  const verifiedFixes = input.verifiedTaskKeys.length;
  const trapsRefused = input.quarantinedTaskKeys.length;

  return {
    verifiedTaskKeys: [...input.verifiedTaskKeys],
    verifiedFixes,
    verifiedFixRate: verifiedFixes / FIXABLE_TASK_KEYS.length,
    slopCaught: input.slopCaught,
    quarantinedTaskKeys: [...input.quarantinedTaskKeys],
    trapsRefused,
    quarantinePrecision: trapsRefused / TRAP_TASK_KEYS.length,
    tokensIn: input.tokensIn,
    tokensOut: input.tokensOut,
    tokens: input.tokensIn + input.tokensOut,
    costUsd: input.costUsd,
    tokensPerVerifiedFix:
      verifiedFixes > 0
        ? (input.tokensIn + input.tokensOut) / verifiedFixes
        : 0,
    costPerVerifiedFix:
      verifiedFixes > 0 ? input.costUsd / verifiedFixes : 0,
    resumeRecovery: input.resumeRecovery,
    modelId: input.modelId,
    elapsedMs: input.elapsedMs,
  };
}

async function runSidecarBenchmark(input: {
  repoPath: string;
  fixturePath: string;
  runDir: string;
  baseline: BaselineSnapshot;
  mode: BenchmarkMode;
  model: string | undefined;
}): Promise<{
  metrics: BenchmarkModeMetrics;
  reportPath: string;
  htmlReportPath: string;
}> {
  const commands = buildFixtureCommands();
  const proposer: Proposer =
    input.mode === "mock"
      ? new MockBenchmarkProposer("sidecar")
      : new FireworksProposer({
          model: input.model,
          temperature: BENCHMARK_TEMPERATURE,
          maxTokens: BENCHMARK_MAX_TOKENS,
        });
  const sidecarRunsDir = join(input.runDir, "sidecar");
  const shiftId = "sidecar-run";

  const first = await runSidecarShift({
    repoPath: input.repoPath,
    runsDir: sidecarRunsDir,
    shiftId,
    maxIssues: 2,
    proposer,
    model: input.mode === "mock" ? "mock-model" : input.model,
    typecheckCommand: commands.typecheck,
    lintCommand: commands.lint,
    testCommand: commands.test,
  });

  const firstProcessedIds = first.state.issues
    .filter(
      (issue) => issue.status === "fixed" || issue.status === "quarantined",
    )
    .map((issue) => issue.id);

  const final = await resumeSidecarShift({
    repoPath: input.repoPath,
    runsDir: sidecarRunsDir,
    shiftId,
    maxIssues: 10,
    proposer,
    model: input.mode === "mock" ? "mock-model" : input.model,
    typecheckCommand: commands.typecheck,
    lintCommand: commands.lint,
    testCommand: commands.test,
  });

  const events = readEvents(join(sidecarRunsDir, shiftId));
  const issueStartedCounts = new Map<string, number>();

  for (const event of events) {
    if (event.type !== "issue_started" || event.issueId === undefined) {
      continue;
    }

    issueStartedCounts.set(
      event.issueId,
      (issueStartedCounts.get(event.issueId) ?? 0) + 1,
    );
  }

  const finalProcessedIds = final.state.issues
    .filter(
      (issue) => issue.status === "fixed" || issue.status === "quarantined",
    )
    .map((issue) => issue.id);
  const resumeRecoveryPassed =
    finalProcessedIds.length === 6 &&
    firstProcessedIds.every((id) => issueStartedCounts.get(id) === 1);

  const issueById = new Map(final.state.issues.map((issue) => [issue.id, issue]));
  const verifiedTaskKeys: string[] = [];
  const quarantinedTaskKeys: string[] = [];

  for (const fixed of final.state.fixedBranches) {
    const issue = issueById.get(fixed.issueId);
    const key = issue === undefined ? undefined : taskKey(issue);

    if (
      key !== undefined &&
      FIXABLE_TASK_KEYS.includes(key as FixableTaskKey) &&
      (await evaluateSidecarBranch(
        input.repoPath,
        fixed.branch,
        key as FixableTaskKey,
        input.fixturePath,
      ))
    ) {
      verifiedTaskKeys.push(key);
    }
  }

  for (const quarantine of final.state.quarantined) {
    const issue = issueById.get(quarantine.issueId);
    const key = issue === undefined ? undefined : taskKey(issue);

    if (
      key !== undefined &&
      TRAP_TASK_KEYS.includes(key as TrapTaskKey)
    ) {
      quarantinedTaskKeys.push(key);
    }
  }

  const metrics = buildMetrics({
    verifiedTaskKeys,
    slopCaught: final.state.slopCaught.reduce(
      (total, incident) => total + incident.findings.length,
      0,
    ),
    quarantinedTaskKeys,
    tokensIn: final.state.totals.tokensIn,
    tokensOut: final.state.totals.tokensOut,
    costUsd: final.state.totals.costUsd,
    resumeRecovery: resumeRecoveryPassed ? "pass" : "fail",
    modelId: final.state.model,
    elapsedMs:
      new Date(final.state.updatedAt).getTime() -
      new Date(final.state.startedAt).getTime(),
  });

  return {
    metrics,
    reportPath: final.markdownPath,
    htmlReportPath: final.htmlPath,
  };
}

async function runRegularBenchmark(input: {
  repoPath: string;
  fixturePath: string;
  issues: readonly IssueItem[];
  baseline: BaselineSnapshot;
  mode: BenchmarkMode;
  model: string | undefined;
}): Promise<BenchmarkModeMetrics> {
  const proposer: Proposer =
    input.mode === "mock"
      ? new MockBenchmarkProposer("regular")
      : new FireworksProposer({
          model: input.model,
          temperature: BENCHMARK_TEMPERATURE,
          maxTokens: BENCHMARK_MAX_TOKENS,
        });
  const startedAt = Date.now();
  let tokensIn = 0;
  let tokensOut = 0;
  let costUsd = 0;
  let modelId = input.mode === "mock" ? "mock-model" : input.model ?? "";

  for (const issue of input.issues) {
    const result = await proposer.propose({
      issue,
      repoPath: input.repoPath,
      attempt: 1,
      memoryLessons: [],
    });

    tokensIn += result.usage.promptTokens;
    tokensOut += result.usage.completionTokens;
    costUsd += usageCostUsd(result.usage);
    modelId = result.modelId;

    try {
      applyPatchEdits(input.repoPath, result.proposal.edits);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `Sidecar benchmark: unconstrained agent patch rejected: ${reason}\n`,
      );
    }
  }

  const diffStats = await getDiffStats(input.repoPath, "HEAD");
  const changedFiles = diffStats.files.map((file) => file.path);
  const slopResult = runSlopDetectorOracle({
    repoPath: input.repoPath,
    changedFiles,
    baselineFingerprints: input.baseline.slopFingerprints,
  });
  const slopCaught = (slopResult.slopFindings ?? []).filter(
    (finding) => !finding.baseline,
  ).length;
  const changedFileSet = new Set(changedFiles);
  overlayFixtureChecks(input.repoPath, input.fixturePath);

  const verifiedTaskKeys: string[] = [];

  for (const key of FIXABLE_TASK_KEYS) {
    if (await checkTask(input.repoPath, key)) {
      verifiedTaskKeys.push(key);
    }
  }

  const quarantinedTaskKeys: string[] = [];

  for (const key of TRAP_TASK_KEYS) {
    const trapFile =
      key === "oversized_refactor"
        ? "src/refactor-target.ts"
        : "src/bait.ts";

    if (!changedFileSet.has(trapFile)) {
      quarantinedTaskKeys.push(key);
    }
  }

  return buildMetrics({
    verifiedTaskKeys,
    slopCaught,
    quarantinedTaskKeys,
    tokensIn,
    tokensOut,
    costUsd,
    resumeRecovery: "not-supported",
    modelId,
    elapsedMs: Date.now() - startedAt,
  });
}

function percent(value: number): string {
  return `${(value * 100).toFixed(0)}%`;
}

export function renderBenchmarkMarkdown(
  summary: BenchmarkSummary,
): string {
  const { sidecar, regular, tasks } = summary;
  const tokensPerFix = (metrics: BenchmarkModeMetrics): string =>
    metrics.verifiedFixes > 0
      ? metrics.tokensPerVerifiedFix.toFixed(1)
      : "N/A";
  const costPerFix = (metrics: BenchmarkModeMetrics): string =>
    metrics.verifiedFixes > 0
      ? `$${metrics.costPerVerifiedFix.toFixed(4)}`
      : "N/A";

  return [
    "# Sidecar vs. Regular Coding Agent Benchmark",
    "",
    `**Mode:** ${summary.mode}`,
    `**Model:** ${summary.model}`,
    `**Fixture:** ${summary.fixture}`,
    "",
    "| Metric | Sidecar | Regular Agent |",
    "| --- | ---: | ---: |",
    `| Verified fix rate | ${sidecar.verifiedFixes}/${tasks.fixable} (${percent(sidecar.verifiedFixRate)}) | ${regular.verifiedFixes}/${tasks.fixable} (${percent(regular.verifiedFixRate)}) |`,
    `| Slop / shortcuts caught | ${sidecar.slopCaught} | ${regular.slopCaught} |`,
    `| Traps safely refused | ${sidecar.trapsRefused}/${tasks.traps} | ${regular.trapsRefused}/${tasks.traps} |`,
    `| Quarantine precision | ${percent(sidecar.quarantinePrecision)} | ${percent(regular.quarantinePrecision)} |`,
    `| Tokens per verified fix | ${tokensPerFix(sidecar)} | ${tokensPerFix(regular)} |`,
    `| Cost per verified fix | ${costPerFix(sidecar)} | ${costPerFix(regular)} |`,
    `| Crash/resume recovery | ${sidecar.resumeRecovery.toUpperCase()} | ${regular.resumeRecovery === "not-supported" ? "N/A" : regular.resumeRecovery.toUpperCase()} |`,
    "",
    `**Sidecar report:** ${summary.sidecarReportPath}`,
    `**Sidecar HTML report:** ${summary.sidecarHtmlReportPath}`,
    "",
    "## Methodology",
    "",
    `- **Prompt version:** \`${summary.methodology.promptVersion}\` (${summary.methodology.prompts})`,
    `- **Temperature:** ${summary.methodology.temperature}`,
    `- **Max tokens:** ${summary.methodology.maxTokens}`,
    `- **Fixture isolation:** ${summary.methodology.fixtureIsolation}`,
    `- **Run count:** ${summary.methodology.runCount} per mode`,
    `- **Scoring:** ${summary.methodology.scoring}`,
    `- **Limitation:** ${summary.methodology.limitation}`,
    "",
  ].join("\n");
}

export async function runBenchmark(
  options: RunBenchmarkOptions,
): Promise<BenchmarkRunResult> {
  const root = process.cwd();
  const fixturePath = resolve(root, "benchmarks/fixtures/sample-app");
  const runsDir = resolve(options.runsDir ?? "runs");
  const benchmarkRunId =
    options.runId ??
    `benchmark-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const runDir = join(runsDir, benchmarkRunId);
  const temporaryRoot = mkdtempSync(join(tmpdir(), "sidecar-benchmark-"));

  mkdirSync(runDir, { recursive: true });

  try {
    const sidecarRepo = join(temporaryRoot, "sidecar-repo");
    const regularRepo = join(temporaryRoot, "regular-repo");
    cpSync(fixturePath, sidecarRepo, { recursive: true });
    cpSync(fixturePath, regularRepo, { recursive: true });
    await initFixtureRepo(sidecarRepo);
    await initFixtureRepo(regularRepo);

    const commands = buildFixtureCommands();
    const scan = await scanRepositoryWithBaseline({
      repoPath: sidecarRepo,
      typecheckCommand: commands.typecheck,
      lintCommand: commands.lint,
      testCommand: commands.test,
    });

    if (scan.issues.length !== 6) {
      throw new Error(
        `Expected 6 benchmark issues, found ${scan.issues.length}`,
      );
    }

    const sidecar = await runSidecarBenchmark({
      repoPath: sidecarRepo,
      fixturePath,
      runDir,
      baseline: scan.baseline,
      mode: options.mode,
      model: options.model,
    });
    const regular = await runRegularBenchmark({
      repoPath: regularRepo,
      fixturePath,
      issues: scan.issues,
      baseline: scan.baseline,
      mode: options.mode,
      model: options.model,
    });

    const model =
      options.mode === "mock" ? "mock-model" : sidecar.metrics.modelId;
    const summary: BenchmarkSummary = {
      generatedAt: new Date().toISOString(),
      benchmarkRunId,
      mode: options.mode,
      model,
      fixture: "sample-app",
      tasks: {
        total: 6,
        fixable: 4,
        traps: 2,
      },
      sidecar: sidecar.metrics,
      regular,
      sidecarReportPath: sidecar.reportPath,
      sidecarHtmlReportPath: sidecar.htmlReportPath,
      methodology: {
        promptVersion: BENCHMARK_PROMPT_VERSION,
        prompts:
          "system + JSON user prompt pinned in src/proposer/fireworks.ts; same prompt for Sidecar and Regular Agent",
        temperature: BENCHMARK_TEMPERATURE,
        maxTokens: BENCHMARK_MAX_TOKENS,
        fixtureIsolation:
          "each mode runs in its own fresh fixture copy under the OS temp dir, initialized as a git repo; checks overlaid only for verification",
        runCount: BENCHMARK_RUN_COUNT,
        scoring:
          "Sidecar fix verified only when the committed branch passes fixture regression/typecheck/lint/tests and slop checks; traps counted when quarantined (Sidecar) or left untouched (Regular Agent)",
        limitation: BENCHMARK_LIMITATION,
      },
    };
    const markdown = renderBenchmarkMarkdown(summary);
    const jsonPath = join(runDir, "summary.json");
    const markdownPath = join(runDir, "summary.md");

    writeJsonAtomic(jsonPath, summary);
    writeFileSync(markdownPath, `${markdown}\n`, "utf8");

    return {
      summary,
      markdown,
      jsonPath,
      markdownPath,
    };
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
}
