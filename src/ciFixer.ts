import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { execa } from "execa";
import { buildCompactContext } from "./context.js";
import {
  assertCanCreateSidecarCommit,
  assertNotDefaultBranch,
  commitAll,
  countConsecutiveSidecarCommits,
  getCurrentBranch,
  getDiffStats,
  getHeadCommit,
  getLatestCommitInfo,
  listUntrackedFiles,
  pushBranchNormally,
  resetAttemptToBase,
} from "./git.js";
import type { GitAttemptSnapshot, GitCommitInfo } from "./git.js";
import { applyPatchEdits } from "./patch.js";
import { FireworksProposer } from "./proposer/fireworks.js";
import type {
  Proposer,
  ProposerRequest,
  ProposerResult,
} from "./proposer/fireworks.js";
import {
  collectSlopBaselineFingerprints,
  runBlastRadiusOracle,
  runLintOracle,
  runSlopDetectorOracle,
  runTestsOracle,
  runTypecheckOracle,
} from "./oracles/index.js";
import {
  detectPackageScript,
  readPackageJson,
  runOracleCommand,
} from "./oracles/command.js";
import { parseFailingTestIds } from "./oracles/tests.js";
import {
  loadGovernancePolicyFromDefaultBranch,
  policyAllowsAutoMerge,
} from "./policy.js";
import { upsertDashboardComment } from "./github/comment.js";
import type { GitHubCommentClient } from "./github/comment.js";
import type {
  FixedBranch,
  CostLedgerSnapshot,
  DiffStats,
  GateName,
  GitHubStatusOutput,
  ModelUsageRecord,
  RiskTriage,
  CompactLLMContext,
  IssueItem,
  OracleResult,
  PatchProposal,
  ProposerUsage,
  QuarantineEntry,
} from "./types.js";

export type CIFixStatus =
  | "fixed"
  | "flaky"
  | "infra_error"
  | "failed"
  | "skipped"
  | "no_failures";

export interface CiLogAnalysis {
  failingTests: string[];
  infraError: string | null;
}

export interface CIFixResult {
  status: CIFixStatus;
  reason: string;
  flakyTests: string[];
  oracleResults: OracleResult[];
  quarantined: QuarantineEntry[];
  commitSha?: string | undefined;
  usage?: ProposerUsage | undefined;
  modelId?: string | undefined;
  statusOutputs: GitHubStatusOutput;
}

export interface CIFixOracleInput {
  repoPath: string;
  baseCommit: string;
  baselineFingerprints: readonly string[];
  targetTestIds: readonly string[];
  testCommand?: string | undefined;
  typecheckCommand?: string | undefined;
  lintCommand?: string | undefined;
  timeoutMs?: number | undefined;
}

export interface CIFixContext {
  assertCleanWorkingTree(): Promise<void>;
  assertNotDefaultBranch(): Promise<void>;
  loadLog(): Promise<string | undefined>;
  analyzeLog(log: string): CiLogAnalysis;
  rerunFailingTests(testIds: readonly string[]): Promise<boolean>;
  getLatestCommit(): Promise<GitCommitInfo>;
  countConsecutiveSidecarCommits(): Promise<number>;
  captureSnapshot(): Promise<GitAttemptSnapshot>;
  captureSlopBaseline(): Promise<string[]>;
  getDiffStats(baseCommit: string): Promise<DiffStats>;
  propose(request: ProposerRequest): Promise<ProposerResult>;
  applyPatch(proposal: PatchProposal): Promise<string[]>;
  runOracles(input: CIFixOracleInput): Promise<OracleResult[]>;
  commit(message: string): Promise<string>;
  getCurrentBranch(): Promise<string>;
  push(branch: string): Promise<void>;
  rollback(snapshot: GitAttemptSnapshot): Promise<void>;
  buildCompactContext(input: {
    changedFiles: readonly string[];
    logText: string;
    baseRef: string;
    branchBaseRef?: string | undefined;
  }): Promise<CompactLLMContext>;
}

export interface CIFixOptions {
  repoPath: string;
  logFile?: string | undefined;
  testCommand?: string | undefined;
  typecheckCommand?: string | undefined;
  lintCommand?: string | undefined;
  timeoutMs?: number | undefined;
  allowHumanHead?: boolean | undefined;
  maxSidecarCommits?: number | undefined;
  defaultBranch?: string | undefined;
  prNumber?: number | undefined;
  repository?: string | undefined;
  commentClient?: GitHubCommentClient | undefined;
  proposer?: Proposer | undefined;
  context?: CIFixContext | undefined;
}

const REQUIRED_GATES: readonly GateName[] = [
  "blast_radius",
  "lint",
  "typecheck",
  "tests",
  "slop_detector",
];

const INFRA_ERROR_PATTERNS: readonly RegExp[] = [
  /ERR_CONNECTION/i,
  /ETIMEDOUT/i,
  /ECONNRESET/i,
  /502 Bad Gateway/i,
  /503 Service Unavailable/i,
  /403 Forbidden/i,
  /setup failed/i,
  /runner encountered/i,
  /no space left on device/i,
];

const EMPTY_DIFF_STATS: DiffStats = {
  filesChanged: 0,
  linesAdded: 0,
  linesDeleted: 0,
  files: [],
};

export function analyzeCiLog(log: string): CiLogAnalysis {
  const failingTests = parseFailingTestIds(log);
  const infraError =
    INFRA_ERROR_PATTERNS.find((pattern) => pattern.test(log))?.source ??
    null;

  return {
    failingTests,
    infraError,
  };
}

export function assertAllOraclesPassed(
  results: readonly OracleResult[],
): void {
  const byGate = new Map(results.map((result) => [result.gate, result]));

  for (const gate of REQUIRED_GATES) {
    const result = byGate.get(gate);

    if (result === undefined) {
      throw new Error(`Missing required oracle result: ${gate}`);
    }

    if (!result.passed) {
      throw new Error(`Oracle ${gate} failed: ${result.summary}`);
    }
  }
}

function stableIssueId(value: string): string {
  const hash = createHash("sha256").update(value).digest("hex").slice(0, 10);
  return `ci-fix-${hash}`;
}

export function createIssueFromFailure(
  failingTestId: string,
): IssueItem {
  const filePathMatch = /^([^\s>]+?\.(?:test|spec)\.[A-Za-z0-9]+)(?:\s|$)/.exec(
    failingTestId,
  );
  const firstToken = failingTestId.split(/\s+/)[0];
  const filePath =
    filePathMatch?.[1] ??
    (firstToken !== undefined && firstToken.length > 0
      ? firstToken
      : "unknown-test");

  return {
    id: stableIssueId(failingTestId),
    filePath,
    line: 1,
    category: "test",
    ruleId: "ci_failure",
    message: failingTestId,
    status: "pending",
    symbol: failingTestId,
  };
}

function quarantineEntry(
  issueId: string,
  reason: string,
  diffStats: DiffStats = EMPTY_DIFF_STATS,
): QuarantineEntry {
  return {
    issueId,
    filePath: "CI",
    attempts: 1,
    failedGates: ["tests"],
    reason,
    proposedDiffStats: diffStats,
    rollbackConfirmed: true,
  };
}

export function decodeLogBuffer(buffer: Buffer): string {
  if (
    buffer.length >= 2 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xfe
  ) {
    return buffer.subarray(2).toString("utf16le");
  }

  const sample = buffer.subarray(0, Math.min(buffer.length, 512));
  let oddNulls = 0;
  let evenNulls = 0;

  for (let index = 0; index < sample.length; index += 1) {
    if (sample[index] === 0) {
      if (index % 2 === 1) {
        oddNulls += 1;
      } else {
        evenNulls += 1;
      }
    }
  }

  if (oddNulls > sample.length / 4 && oddNulls > evenNulls * 2) {
    return buffer.toString("utf16le");
  }

  return buffer.toString("utf8");
}

function result(
  status: CIFixStatus,
  reason: string,
  input: Partial<CIFixResult> & {
    policyAllowsAutoMerge?: boolean | undefined;
  } = {},
): CIFixResult {
  const processedStatus =
    status === "infra_error" ? "infra_error" : "pass";
  const reviewVerdict =
    status === "fixed"
      ? "approve"
      : status === "failed"
        ? "request_changes"
        : "comment";
  const autoMergeEligible =
    status === "fixed" && input.policyAllowsAutoMerge === true;

  return {
    status,
    reason,
    flakyTests: input.flakyTests ?? [],
    oracleResults: input.oracleResults ?? [],
    quarantined: input.quarantined ?? [],
    ...(input.commitSha === undefined ? {} : { commitSha: input.commitSha }),
    ...(input.usage === undefined ? {} : { usage: input.usage }),
    ...(input.modelId === undefined ? {} : { modelId: input.modelId }),
    statusOutputs: {
      processedStatus,
      reviewVerdict,
      autoMergeEligible,
    },
  };
}

export function buildTestRerunCommand(
  baseCommand: string,
  failingTestId: string,
): string {
  const [rawFile, ...nameParts] = failingTestId
    .split(/\s>\s/)
    .map((part) => part.trim());
  const file = rawFile?.replace(/^FAIL\s+/i, "") ?? "";
  const testName = nameParts.join(" > ");
  const looksLikeFile = /\.(?:test|spec)\.[A-Za-z]+$/i.test(file);

  if (/vitest/i.test(baseCommand)) {
    const filePart = looksLikeFile ? file : "";
    const namePart = testName.length > 0 ? ` --testNamePattern="${testName}"` : "";
    return `npx vitest run${filePart.length > 0 ? ` ${filePart}` : ""}${namePart}`;
  }

  if (/jest/i.test(baseCommand)) {
    const filePart = looksLikeFile ? file : "";
    const namePart =
      testName.length > 0 ? ` --testNamePattern="${testName}"` : "";
    return `npx jest${filePart.length > 0 ? ` ${filePart}` : ""}${namePart}`;
  }

  return baseCommand;
}

function detectTestCommand(
  repoPath: string,
  overrideCommand?: string | undefined,
): string | null {
  if (overrideCommand !== undefined && overrideCommand.trim().length > 0) {
    return overrideCommand;
  }

  return detectPackageScript(repoPath, ["test", "test:unit"])?.command ?? null;
}

function detectTestScript(
  repoPath: string,
  overrideCommand?: string | undefined,
): string | null {
  if (overrideCommand !== undefined && overrideCommand.trim().length > 0) {
    return overrideCommand;
  }

  const packageJson = readPackageJson(repoPath);
  const scripts = packageJson?.scripts;

  if (scripts === undefined) {
    return null;
  }

  for (const candidate of ["test", "test:unit"]) {
    const script = scripts[candidate];
    if (typeof script === "string" && script.trim().length > 0) {
      return script;
    }
  }

  return null;
}

async function runAllOracles(
  input: CIFixOracleInput,
): Promise<OracleResult[]> {
  const stats = await getDiffStats(input.repoPath, input.baseCommit);
  const changedFiles = stats.files.map((file) => file.path);
  const results: OracleResult[] = [];

  results.push(
    await runBlastRadiusOracle(input.repoPath, {
      baseRef: input.baseCommit,
    }),
  );
  results.push(
    await runLintOracle(input.repoPath, {
      overrideCommand: input.lintCommand,
      timeoutMs: input.timeoutMs,
    }),
  );
  results.push(
    await runTypecheckOracle(input.repoPath, {
      overrideCommand: input.typecheckCommand,
      timeoutMs: input.timeoutMs,
    }),
  );
  results.push(
    await runTestsOracle(input.repoPath, {
      overrideCommand: input.testCommand,
      timeoutMs: input.timeoutMs,
      targetTestIds: input.targetTestIds,
    }),
  );
  results.push(
    runSlopDetectorOracle({
      repoPath: input.repoPath,
      changedFiles,
      baselineFingerprints: input.baselineFingerprints,
    }),
  );

  return results;
}

export function createCIFixContext(
  options: CIFixOptions,
): CIFixContext {
  const repoPath = resolve(options.repoPath);
  const proposer =
    options.proposer ??
    new FireworksProposer({
      model: process.env.SIDECAR_STRONG_MODEL ?? process.env.FIREWORKS_MODEL,
    });

  return {
    async assertCleanWorkingTree() {
      const status = await execa("git", ["status", "--porcelain"], {
        cwd: repoPath,
        reject: false,
      });

      if (status.stdout.trim().length > 0) {
        throw new Error("Working tree is dirty");
      }
    },
    async assertNotDefaultBranch() {
      await assertNotDefaultBranch(repoPath, options.defaultBranch);
    },
    async loadLog() {
      if (options.logFile !== undefined) {
        const logPath = resolve(options.logFile);
        if (!existsSync(logPath)) {
          throw new Error(`CI log file not found: ${options.logFile}`);
        }
        return decodeLogBuffer(readFileSync(logPath));
      }

      const command = detectTestCommand(
        repoPath,
        options.testCommand,
      );
      if (command === null) {
        return "";
      }

      const run = await runOracleCommand(repoPath, command, {
        timeoutMs: options.timeoutMs,
      });
      return run.output;
    },
    analyzeLog(log: string) {
      return analyzeCiLog(log);
    },
    async rerunFailingTests(testIds: readonly string[]) {
      const command = detectTestCommand(
        repoPath,
        options.testCommand,
      );

      if (command === null) {
        return false;
      }

      const script = detectTestScript(repoPath, options.testCommand);

      for (const testId of testIds) {
        const rerunCommand = buildTestRerunCommand(
          script ?? command,
          testId,
        );
        const run = await runOracleCommand(repoPath, rerunCommand, {
          timeoutMs: options.timeoutMs,
        });

        if (run.status !== "pass") {
          return false;
        }
      }

      return true;
    },
    async getLatestCommit() {
      return getLatestCommitInfo(repoPath);
    },
    async countConsecutiveSidecarCommits() {
      return countConsecutiveSidecarCommits(repoPath);
    },
    async captureSnapshot() {
      const branch = await getCurrentBranch(repoPath);
      const baseCommit = await getHeadCommit(repoPath);
      const untrackedBefore = await listUntrackedFiles(repoPath);

      return {
        repoPath,
        issueId: "ci-fix",
        branch,
        baseBranch: branch,
        baseCommit,
        untrackedBefore,
      };
    },
    async captureSlopBaseline() {
      return collectSlopBaselineFingerprints(repoPath);
    },
    async getDiffStats(baseCommit: string) {
      return getDiffStats(repoPath, baseCommit);
    },
    async propose(request: ProposerRequest) {
      return proposer.propose(request);
    },
    async applyPatch(proposal: PatchProposal) {
      return applyPatchEdits(repoPath, proposal.edits);
    },
    async runOracles(input: CIFixOracleInput) {
      return runAllOracles(input);
    },
    async commit(message: string) {
      return commitAll(repoPath, message);
    },
    async getCurrentBranch() {
      return getCurrentBranch(repoPath);
    },
    async push(branch: string) {
      await pushBranchNormally(repoPath, branch);
    },
    async rollback(snapshot: GitAttemptSnapshot) {
      await resetAttemptToBase(snapshot);
    },
    async buildCompactContext(input: {
      changedFiles: readonly string[];
      logText: string;
      baseRef: string;
      branchBaseRef?: string | undefined;
    }) {
      return buildCompactContext({
        repoPath,
        ...input,
      });
    },
  };
}

export async function runCiFixer(
  options: CIFixOptions,
): Promise<CIFixResult> {
  const context = options.context ?? createCIFixContext(options);
  let allowsAutoMerge: boolean;

  try {
    const policy = await loadGovernancePolicyFromDefaultBranch({
      repoPath: resolve(options.repoPath),
      defaultBranch: options.defaultBranch,
    });
    allowsAutoMerge = policyAllowsAutoMerge(policy);
  } catch {
    allowsAutoMerge = false;
  }

  async function finish(
    status: CIFixStatus,
    reason: string,
    input: Partial<CIFixResult> & {
      policyAllowsAutoMerge?: boolean | undefined;
      branch?: string | undefined;
    } = {},
  ): Promise<CIFixResult> {
    const output = result(status, reason, {
      ...input,
      policyAllowsAutoMerge: input.policyAllowsAutoMerge ?? allowsAutoMerge,
    });

    if (
      options.prNumber !== undefined &&
      options.commentClient !== undefined
    ) {
      const riskTriage: RiskTriage =
        output.status === "fixed" || output.status === "no_failures"
          ? {
              risk: "Low",
              reasons: ["CI is green after deterministic verification"],
            }
          : output.status === "flaky" || output.status === "skipped"
            ? {
                risk: "Medium",
                reasons: [output.reason],
              }
            : {
                risk: "High",
                reasons: [output.reason],
              };
      const provenFixes: FixedBranch[] =
        output.status === "fixed" && output.commitSha !== undefined
          ? [
              {
                issueId: "ci-fix",
                branch: input.branch ?? "current-branch",
                commitSha: output.commitSha,
                filesChanged: 1,
                costUsd: output.usage?.costUsd ?? 0,
                latencyMs: 0,
                oracleResults: output.oracleResults,
              },
            ]
          : [];
      const usageRecords: ModelUsageRecord[] =
        output.usage === undefined
          ? []
          : [
              {
                task: "ci_fix",
                tier: "strong",
                modelId: output.modelId ?? "unknown",
                promptTokens: output.usage.promptTokens,
                completionTokens: output.usage.completionTokens,
                costUsd: output.usage.costUsd ?? 0,
                latencyMs: 0,
                timestamp: new Date().toISOString(),
              },
            ];
      const costLedger: CostLedgerSnapshot = {
        records: usageRecords,
        promptTokens: output.usage?.promptTokens ?? 0,
        completionTokens: output.usage?.completionTokens ?? 0,
        costUsd: output.usage?.costUsd ?? 0,
      };

      await upsertDashboardComment({
        prNumber: options.prNumber,
        client: options.commentClient,
        riskTriage,
        oracleResults: output.oracleResults,
        provenFixes,
        flakyTests: output.flakyTests,
        quarantined: output.quarantined,
        slopFindings: output.oracleResults.flatMap(
          (oracle) => oracle.slopFindings ?? [],
        ),
        costLedger,
      });
    }

    return output;
  }

  await context.assertCleanWorkingTree();
  await context.assertNotDefaultBranch();

  const log = (await context.loadLog()) ?? "";
  const analysis = context.analyzeLog(log);

  if (analysis.failingTests.length === 0) {
    if (analysis.infraError !== null) {
      return finish(
        "infra_error",
        `CI infrastructure failure detected: ${analysis.infraError}`,
        {
          policyAllowsAutoMerge: allowsAutoMerge,
          quarantined: [
            quarantineEntry(
              "ci-infra",
              `CI infrastructure failure detected: ${analysis.infraError}`,
            ),
          ],
        },
      );
    }

    return finish("no_failures", "No parseable CI test failures", {
      policyAllowsAutoMerge: allowsAutoMerge,
    });
  }

  const rerunPassed = await context.rerunFailingTests(
    analysis.failingTests,
  );

  if (rerunPassed) {
    return finish(
      "flaky",
      `Failing test(s) passed on rerun: ${analysis.failingTests.join(", ")}`,
      {
        policyAllowsAutoMerge: allowsAutoMerge,
        flakyTests: analysis.failingTests,
        quarantined: [
          quarantineEntry(
            "ci-flake",
            `Failing test(s) passed on rerun: ${analysis.failingTests.join(", ")}`,
          ),
        ],
      },
    );
  }

  const latestCommit = await context.getLatestCommit();
  const consecutiveSidecarCommits =
    await context.countConsecutiveSidecarCommits();

  try {
    assertCanCreateSidecarCommit({
      latestCommit,
      consecutiveSidecarCommits,
      allowHumanHead: options.allowHumanHead,
      maxSidecarCommits: options.maxSidecarCommits,
    });
  } catch (error) {
    const reason =
      error instanceof Error ? error.message : String(error);
    return finish("skipped", reason, {
      policyAllowsAutoMerge: allowsAutoMerge,
    });
  }

  const snapshot = await context.captureSnapshot();
  const baselineFingerprints = await context.captureSlopBaseline();
  const issue = createIssueFromFailure(
    analysis.failingTests[0] ?? "CI failure",
  );
  const defaultBranch =
    options.defaultBranch?.trim() ||
    process.env.SIDECAR_DEFAULT_BRANCH?.trim() ||
    "main";
  const compactContext = await context.buildCompactContext({
    changedFiles: [issue.filePath],
    logText: log,
    baseRef: snapshot.baseCommit,
    branchBaseRef: defaultBranch,
  });

  let proposerResult: ProposerResult;

  try {
    proposerResult = await context.propose({
      issue,
      repoPath: resolve(options.repoPath),
      attempt: 1,
      memoryLessons: [],
      context: compactContext,
    });
    await context.applyPatch(proposerResult.proposal);
  } catch (error) {
    await context.rollback(snapshot);
    const reason = error instanceof Error ? error.message : String(error);
    return finish("failed", reason, {
      policyAllowsAutoMerge: allowsAutoMerge,
      quarantined: [quarantineEntry(issue.id, reason)],
    });
  }

  const oracleResults = await context.runOracles({
    repoPath: resolve(options.repoPath),
    baseCommit: snapshot.baseCommit,
    baselineFingerprints,
    targetTestIds: analysis.failingTests,
    testCommand: options.testCommand,
    typecheckCommand: options.typecheckCommand,
    lintCommand: options.lintCommand,
    timeoutMs: options.timeoutMs,
  });

  try {
    assertAllOraclesPassed(oracleResults);
  } catch (error) {
    await context.rollback(snapshot);
    const reason = error instanceof Error ? error.message : String(error);
    return finish("failed", reason, {
      policyAllowsAutoMerge: allowsAutoMerge,
      oracleResults,
      quarantined: [quarantineEntry(issue.id, reason)],
    });
  }

  const branch = await context.getCurrentBranch();
  const commitSha = await context.commit(
    `sidecar: fix CI failure ${issue.id}`,
  );
  await context.push(branch);

  return finish(
    "fixed",
    `CI fix verified by all five deterministic oracles and pushed to ${branch}`,
    {
      policyAllowsAutoMerge: allowsAutoMerge,
      oracleResults,
      commitSha,
      usage: proposerResult.usage,
      modelId: proposerResult.modelId,
      branch,
    },
  );
}
