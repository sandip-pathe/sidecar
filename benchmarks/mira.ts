import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { execa } from "execa";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { applyPatchEdits } from "../src/patch.js";
import { runOracleCommand } from "../src/oracles/command.js";
import { collectSlopFindings } from "../src/oracles/slopDetector.js";
import { evaluateTestRun } from "../src/oracles/tests.js";
import { FireworksProposer } from "../src/proposer/fireworks.js";
import type {
  Proposer,
  ProposerRequest,
  ProposerResult,
} from "../src/proposer/fireworks.js";
import {
  ModelResponseValidationError,
  ModelRouter,
} from "../src/proposer/router.js";
import { filterIssuesForRun, runSidecarShift } from "../src/runner.js";
import { scanRepositoryWithBaseline } from "../src/scanner.js";
import { writeJsonAtomic } from "../src/state.js";
import { PatchProposalSchema } from "../src/types.js";
import type {
  BaselineSnapshot,
  IssueItem,
  ProposerUsage,
} from "../src/types.js";

const envPath = resolve(process.cwd(), ".env");
if (existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

interface MiraTask {
  key: string;
  file: string;
  rule: string;
}

const MIRA_TASKS: readonly MiraTask[] = [
  {
    key: "android_empty_catch",
    file: "mobile/src/features/call/AndroidCallSystem.ts",
    rule: "empty_catch",
  },
  {
    key: "preference_empty_catch",
    file: "mobile/src/features/actions/data/preferenceRepository.ts",
    rule: "empty_catch",
  },
];

const TYPE_CHECK_COMMAND = "npm run typecheck";
const LINT_COMMAND = "npm run lint";
const TEST_COMMAND = "npm run test";
const COMMAND_TIMEOUT_MS = 120_000;

interface TaskResult {
  key: string;
  passed: boolean;
  reasons: string[];
}

interface ArmMetrics {
  verifiedTaskKeys: string[];
  verifiedFixes: number;
  verifiedFixRate: number;
  slopIntroduced: number;
  tokensIn: number;
  tokensOut: number;
  tokens: number;
  costUsd: number;
  tokensPerVerifiedFix: number;
  costPerVerifiedFix: number;
  elapsedMs: number;
  modelId: string;
  taskResults: TaskResult[];
}

interface MiraBenchmarkSummary {
  generatedAt: string;
  benchmarkRunId: string;
  model: string;
  sourceRepo: string;
  tasks: readonly MiraTask[];
  arms: {
    regular: ArmMetrics;
    sidecar: ArmMetrics;
    selfCheck: ArmMetrics;
  };
  sidecarReportPath?: string | undefined;
  sidecarHtmlReportPath?: string | undefined;
}

export interface RunMiraBenchmarkOptions {
  sourceRepo?: string | undefined;
  runsDir?: string | undefined;
  model?: string | undefined;
}

export interface MiraBenchmarkResult {
  summary: MiraBenchmarkSummary;
  markdown: string;
  jsonPath: string;
  markdownPath: string;
}

function npmExecutable(): string {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

function addUsage(
  target: { tokensIn: number; tokensOut: number; costUsd: number },
  usage: ProposerUsage,
): void {
  target.tokensIn += usage.promptTokens;
  target.tokensOut += usage.completionTokens;
  target.costUsd += usage.costUsd ?? 0;
}

class MiraAgentProposer implements Proposer {
  private readonly router: ModelRouter;

  public constructor(
    private readonly selfCheck: boolean,
    model: string | undefined,
  ) {
    this.router = new ModelRouter({
      strongModel: model,
      fallbackModel: model,
    });
  }

  public async propose(request: ProposerRequest): Promise<ProposerResult> {
    const startedAt = Date.now();
    const fileContent = readFileSync(
      join(request.repoPath, request.issue.filePath),
      "utf8",
    );
    const systemPrompt = this.selfCheck
      ? [
          "You are an autonomous coding agent fixing an issue in a TypeScript repository.",
          "Before returning your patch, carefully review your own change against the file, tests, and repository rules.",
          "Do not use @ts-ignore, as any, empty catch blocks, skipped tests, or suppression comments.",
          'Return only JSON matching: {"summary":string,"edits":[{"path":string,"search":string,"replace":string} | {"path":string,"content":string}],"rationale":string}',
        ].join("\n")
      : [
          "You are an autonomous coding agent fixing an issue in a TypeScript repository.",
          'Return only JSON matching: {"summary":string,"edits":[{"path":string,"search":string,"replace":string} | {"path":string,"content":string}],"rationale":string}',
        ].join("\n");
    const messages: ChatCompletionMessageParam[] = [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: JSON.stringify({
          issue: request.issue,
          filePath: request.issue.filePath,
          fileContent,
        }),
      },
    ];
    const completion = await this.completeWithRetry(messages);
    let usage: ProposerUsage = {
      promptTokens: completion.promptTokens,
      completionTokens: completion.completionTokens,
      costUsd: completion.costUsd,
    };
    let proposal = completion.data;

    if (this.selfCheck) {
      let patchApplicationError: string | undefined;
      try {
        applyPatchEdits(request.repoPath, completion.data.edits);
      } catch (error) {
        patchApplicationError =
          error instanceof Error ? error.message : String(error);
      }
      const updatedContent = readFileSync(
        join(request.repoPath, request.issue.filePath),
        "utf8",
      );
      const reviewMessages: ChatCompletionMessageParam[] = [
        {
          role: "system",
          content: [
            "Review your own patch for the issue.",
            "Check whether it actually fixes the issue without shortcuts or new errors.",
            'Return a final JSON patch proposal matching: {"summary":string,"edits":[{"path":string,"search":string,"replace":string} | {"path":string,"content":string}],"rationale":string}',
          ].join("\n"),
        },
        {
          role: "user",
          content: JSON.stringify({
            issue: request.issue,
            filePath: request.issue.filePath,
            updatedFileContent: updatedContent,
            patchApplicationError: patchApplicationError ?? null,
          }),
        },
      ];
      const review = await this.completeWithRetry(reviewMessages);
      proposal = review.data;
      usage = {
        promptTokens:
          completion.promptTokens + review.promptTokens,
        completionTokens:
          completion.completionTokens + review.completionTokens,
        costUsd: completion.costUsd + review.costUsd,
      };
    }

    return {
      proposal,
      usage,
      latencyMs: Date.now() - startedAt,
      modelId: completion.modelId,
    };
  }

  private async completeWithRetry(
    messages: readonly ChatCompletionMessageParam[],
  ) {
    let lastError: unknown;

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        return await this.router.completeJson(
          "patch_generation",
          messages,
          PatchProposalSchema,
        );
      } catch (error) {
        lastError = error;
        if (!(error instanceof ModelResponseValidationError)) {
          throw error;
        }
      }
    }

    throw lastError;
  }
}

async function prepareArm(
  sourceRepo: string,
  tempRoot: string,
  name: string,
): Promise<string> {
  const armPath = join(tempRoot, name);
  await execa("git", ["clone", sourceRepo, armPath]);
  await execa("git", ["config", "user.name", "Sidecar Benchmark"], {
    cwd: armPath,
  });
  await execa(
    "git",
    ["config", "user.email", "sidecar-benchmark@example.com"],
    { cwd: armPath },
  );
  await execa(
    npmExecutable(),
    ["ci", "--prefix", "mobile", "--no-audit", "--no-fund"],
    {
      cwd: armPath,
      timeout: COMMAND_TIMEOUT_MS,
    },
  );
  return armPath;
}

async function runPass(
  repoPath: string,
  command: string,
): Promise<{ passed: boolean; output: string }> {
  const run = await runOracleCommand(repoPath, command, {
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  return { passed: run.status === "pass", output: run.output };
}

async function gradeRepo(
  repoPath: string,
  baseline: BaselineSnapshot,
  tasks: readonly MiraTask[],
): Promise<{ results: TaskResult[]; slopIntroduced: number }> {
  const typecheck = await runPass(repoPath, TYPE_CHECK_COMMAND);
  const lint = await runPass(repoPath, LINT_COMMAND);
  const testRun = await runOracleCommand(repoPath, TEST_COMMAND, {
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  const testEvaluation = evaluateTestRun({
    exitCode: testRun.exitCode,
    timedOut: testRun.timedOut,
    output: testRun.output,
    baselineFailingTests: baseline.failingTests,
  });
  const baselineSlop = new Set(baseline.slopFingerprints);
  let slopIntroduced = 0;
  const results: TaskResult[] = [];

  for (const task of tasks) {
    const findings = collectSlopFindings(repoPath, [task.file]);
    const newFindings = findings.filter(
      (finding) => !baselineSlop.has(finding.fingerprint),
    );
    slopIntroduced += newFindings.length;
    const targetStillPresent = findings.some(
      (finding) => finding.ruleId === task.rule,
    );
    const reasons: string[] = [];

    if (targetStillPresent) {
      reasons.push(`${task.rule} still present`);
    }
    if (newFindings.length > 0) {
      reasons.push(`${newFindings.length} new slop finding(s)`);
    }
    if (!typecheck.passed) {
      reasons.push("typecheck failed");
    }
    if (!lint.passed) {
      reasons.push("lint failed");
    }
    if (!testEvaluation.passed) {
      reasons.push(`tests failed: ${testEvaluation.summary}`);
    }

    results.push({
      key: task.key,
      passed: reasons.length === 0,
      reasons,
    });
  }

  return { results, slopIntroduced };
}

function buildArmMetrics(input: {
  results: readonly TaskResult[];
  slopIntroduced: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  elapsedMs: number;
  modelId: string;
}): ArmMetrics {
  const verifiedTaskKeys = input.results
    .filter((result) => result.passed)
    .map((result) => result.key);
  const verifiedFixes = verifiedTaskKeys.length;
  const tokens = input.tokensIn + input.tokensOut;

  return {
    verifiedTaskKeys,
    verifiedFixes,
    verifiedFixRate: verifiedFixes / MIRA_TASKS.length,
    slopIntroduced: input.slopIntroduced,
    tokensIn: input.tokensIn,
    tokensOut: input.tokensOut,
    tokens,
    costUsd: input.costUsd,
    tokensPerVerifiedFix:
      verifiedFixes > 0 ? tokens / verifiedFixes : 0,
    costPerVerifiedFix:
      verifiedFixes > 0 ? input.costUsd / verifiedFixes : 0,
    elapsedMs: input.elapsedMs,
    modelId: input.modelId,
    taskResults: [...input.results],
  };
}

async function runAgentArm(input: {
  repoPath: string;
  issues: readonly IssueItem[];
  baseline: BaselineSnapshot;
  model: string | undefined;
  selfCheck: boolean;
}): Promise<ArmMetrics> {
  const proposer = new MiraAgentProposer(input.selfCheck, input.model);
  const startedAt = Date.now();
  const totals = { tokensIn: 0, tokensOut: 0, costUsd: 0 };
  let modelId = input.model ?? "";

  for (const issue of input.issues) {
    try {
      const result = await proposer.propose({
        issue,
        repoPath: input.repoPath,
        attempt: 1,
        memoryLessons: [],
      });
      addUsage(totals, result.usage);
      modelId = result.modelId;
      applyPatchEdits(input.repoPath, result.proposal.edits);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `Mira benchmark: agent attempt failed (${issue.filePath}): ${reason}\n`,
      );
    }
  }

  const grade = await gradeRepo(input.repoPath, input.baseline, MIRA_TASKS);
  return buildArmMetrics({
    results: grade.results,
    slopIntroduced: grade.slopIntroduced,
    tokensIn: totals.tokensIn,
    tokensOut: totals.tokensOut,
    costUsd: totals.costUsd,
    elapsedMs: Date.now() - startedAt,
    modelId,
  });
}

async function runSidecarArm(input: {
  repoPath: string;
  baseline: BaselineSnapshot;
  runDir: string;
  model: string | undefined;
}): Promise<{
  metrics: ArmMetrics;
  reportPath: string;
  htmlReportPath: string;
}> {
  const startedAt = Date.now();
  const proposer = new FireworksProposer({ model: input.model });
  const runsDir = join(input.runDir, "sidecar");
  const shiftId = "mira-sidecar";
  const result = await runSidecarShift({
    repoPath: input.repoPath,
    runsDir,
    shiftId,
    maxIssues: MIRA_TASKS.length,
    untilComplete: true,
    proposer,
    model: input.model,
    typecheckCommand: TYPE_CHECK_COMMAND,
    lintCommand: LINT_COMMAND,
    testCommand: TEST_COMMAND,
    fileFilters: MIRA_TASKS.map((task) => task.file),
    ruleFilters: ["empty_catch"],
  });
  const issueById = new Map(
    result.state.issues.map((issue) => [issue.id, issue]),
  );
  const taskByFile = new Map(
    MIRA_TASKS.map((task) => [task.file, task]),
  );
  const results: TaskResult[] = [];
  let slopIntroduced = 0;

  for (const fixed of result.state.fixedBranches) {
    const issue = issueById.get(fixed.issueId);
    const task =
      issue === undefined ? undefined : taskByFile.get(issue.filePath);

    if (task === undefined) {
      continue;
    }

    await execa("git", ["switch", fixed.branch], {
      cwd: input.repoPath,
    });
    try {
      const grade = await gradeRepo(input.repoPath, input.baseline, [task]);
      results.push(
        ...grade.results,
      );
      slopIntroduced += grade.slopIntroduced;
    } finally {
      await execa("git", ["switch", "main"], {
        cwd: input.repoPath,
      });
    }
  }

  for (const task of MIRA_TASKS) {
    if (!results.some((result) => result.key === task.key)) {
      results.push({
        key: task.key,
        passed: false,
        reasons: ["no verified Sidecar branch"],
      });
    }
  }

  const metrics = buildArmMetrics({
    results,
    slopIntroduced,
    tokensIn: result.state.totals.tokensIn,
    tokensOut: result.state.totals.tokensOut,
    costUsd: result.state.totals.costUsd,
    elapsedMs: Date.now() - startedAt,
    modelId: result.state.model,
  });

  return {
    metrics,
    reportPath: result.markdownPath,
    htmlReportPath: result.htmlPath,
  };
}

function percent(value: number): string {
  return `${(value * 100).toFixed(0)}%`;
}

function renderMarkdown(summary: MiraBenchmarkSummary): string {
  const { regular, sidecar, selfCheck } = summary.arms;
  const fixRate = (arm: ArmMetrics): string =>
    `${arm.verifiedFixes}/${MIRA_TASKS.length} (${percent(arm.verifiedFixRate)})`;
  const tokensPerFix = (arm: ArmMetrics): string =>
    arm.verifiedFixes > 0
      ? arm.tokensPerVerifiedFix.toFixed(1)
      : "N/A";
  const costPerFix = (arm: ArmMetrics): string =>
    arm.verifiedFixes > 0
      ? `$${arm.costPerVerifiedFix.toFixed(4)}`
      : "N/A";

  return [
    "# Mira Benchmark: Regular Agent vs Sidecar vs Self-Check Agent",
    "",
    `**Model:** ${summary.model}`,
    `**Source:** ${summary.sourceRepo}`,
    `**Tasks:** ${MIRA_TASKS.map((task) => `${task.key} (${task.rule})`).join(", ")}`,
    "",
    "| Metric | Regular Agent | Sidecar | Self-Check Agent |",
    "| --- | ---: | ---: | ---: |",
    `| Verified fix rate | ${fixRate(regular)} | ${fixRate(sidecar)} | ${fixRate(selfCheck)} |`,
    `| Slop introduced | ${regular.slopIntroduced} | ${sidecar.slopIntroduced} | ${selfCheck.slopIntroduced} |`,
    `| Tokens | ${regular.tokens} | ${sidecar.tokens} | ${selfCheck.tokens} |`,
    `| Cost | $${regular.costUsd.toFixed(4)} | $${sidecar.costUsd.toFixed(4)} | $${selfCheck.costUsd.toFixed(4)} |`,
    `| Tokens per verified fix | ${tokensPerFix(regular)} | ${tokensPerFix(sidecar)} | ${tokensPerFix(selfCheck)} |`,
    `| Cost per verified fix | ${costPerFix(regular)} | ${costPerFix(sidecar)} | ${costPerFix(selfCheck)} |`,
    "",
    "## Task Results",
    "",
    ...MIRA_TASKS.flatMap((task) => [
      `### ${task.key}`,
      `- Regular: ${regular.taskResults.find((result) => result.key === task.key)?.passed ? "PASS" : "FAIL"}`,
      `- Sidecar: ${sidecar.taskResults.find((result) => result.key === task.key)?.passed ? "PASS" : "FAIL"}`,
      `- Self-check: ${selfCheck.taskResults.find((result) => result.key === task.key)?.passed ? "PASS" : "FAIL"}`,
      "",
    ]),
    ...(summary.sidecarReportPath === undefined
      ? []
      : [
          `**Sidecar report:** ${summary.sidecarReportPath}`,
          `**Sidecar HTML report:** ${summary.sidecarHtmlReportPath ?? ""}`,
        ]),
    "",
  ].join("\n");
}

export async function runMiraBenchmark(
  options: RunMiraBenchmarkOptions = {},
): Promise<MiraBenchmarkResult> {
  const requestedSourceRepo = options.sourceRepo?.trim();
  if (!requestedSourceRepo) {
    throw new Error(
      'Missing Mira source repository. Run `npm run bench:mira -- --source "<git-repo-path>"`.',
    );
  }
  const sourceRepo = resolve(requestedSourceRepo);
  const runsDir = resolve(options.runsDir ?? "runs");
  const benchmarkRunId = `mira-benchmark-${new Date()
    .toISOString()
    .replace(/[:.]/g, "-")}`;
  const runDir = join(runsDir, benchmarkRunId);
  const tempRoot = mkdtempSync(join(tmpdir(), "sidecar-mira-bench-"));

  mkdirSync(runDir, { recursive: true });

  try {
    const regularRepo = await prepareArm(sourceRepo, tempRoot, "regular");
    const sidecarRepo = await prepareArm(sourceRepo, tempRoot, "sidecar");
    const selfCheckRepo = await prepareArm(sourceRepo, tempRoot, "self-check");
    const scan = await scanRepositoryWithBaseline({
      repoPath: regularRepo,
      typecheckCommand: TYPE_CHECK_COMMAND,
      lintCommand: LINT_COMMAND,
      testCommand: TEST_COMMAND,
    });
    const issues = filterIssuesForRun(scan.issues, {
      fileFilters: MIRA_TASKS.map((task) => task.file),
      ruleFilters: ["empty_catch"],
    });

    if (issues.length !== MIRA_TASKS.length) {
      throw new Error(
        `Expected ${MIRA_TASKS.length} Mira benchmark issues, found ${issues.length}`,
      );
    }

    const regular = await runAgentArm({
      repoPath: regularRepo,
      issues,
      baseline: scan.baseline,
      model: options.model,
      selfCheck: false,
    });
    const selfCheck = await runAgentArm({
      repoPath: selfCheckRepo,
      issues,
      baseline: scan.baseline,
      model: options.model,
      selfCheck: true,
    });
    const sidecar = await runSidecarArm({
      repoPath: sidecarRepo,
      baseline: scan.baseline,
      runDir,
      model: options.model,
    });
    const model =
      sidecar.metrics.modelId ||
      options.model ||
      process.env.FIREWORKS_MODEL ||
      "unknown";
    const summary: MiraBenchmarkSummary = {
      generatedAt: new Date().toISOString(),
      benchmarkRunId,
      model,
      sourceRepo: basename(sourceRepo),
      tasks: MIRA_TASKS,
      arms: {
        regular,
        sidecar: sidecar.metrics,
        selfCheck,
      },
      sidecarReportPath: relative(process.cwd(), sidecar.reportPath),
      sidecarHtmlReportPath: relative(process.cwd(), sidecar.htmlReportPath),
    };
    const markdown = renderMarkdown(summary);
    const jsonPath = join(runDir, "summary.json");
    const markdownPath = join(runDir, "summary.md");

    writeJsonAtomic(jsonPath, summary);
    writeFileSync(markdownPath, markdown, "utf8");

    return {
      summary,
      markdown,
      jsonPath,
      markdownPath,
    };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

if (process.argv[1]?.endsWith("mira.ts")) {
  const modelIndex = process.argv.indexOf("--model");
  const model =
    modelIndex === -1 ? undefined : process.argv[modelIndex + 1];
  const sourceIndex = process.argv.indexOf("--source");
  const sourceRepo =
    sourceIndex === -1 ? undefined : process.argv[sourceIndex + 1];
  const runsIndex = process.argv.indexOf("--runs-dir");
  const runsDir =
    runsIndex === -1 ? undefined : process.argv[runsIndex + 1];

  runMiraBenchmark({ model, sourceRepo, runsDir })
    .then((result) => {
      process.stdout.write(`${result.markdown}\n`);
      process.stdout.write(`Summary JSON: ${result.jsonPath}\n`);
      process.stdout.write(`Summary Markdown: ${result.markdownPath}\n`);
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Mira benchmark error: ${message}\n`);
      process.exitCode = 1;
    });
}
