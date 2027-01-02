import { z } from "zod";
import { buildCompactContext } from "./context.js";
import { getDiffStats } from "./git.js";
import {
  loadGovernancePolicyFromDefaultBranch,
  loadInstructionFiles,
  policyAllowsAutoMerge,
  renderUntrustedInstructions,
} from "./policy.js";
import {
  runBlastRadiusOracle,
  runLintOracle,
  runSlopDetectorOracle,
  runTestsOracle,
  runTypecheckOracle,
} from "./oracles/index.js";
import { collectSlopFindings } from "./oracles/slopDetector.js";
import { ModelRouter } from "./proposer/router.js";
import type { ModelCompletion } from "./proposer/router.js";
import {
  parseSidecarCommands,
  parseSidecarLabels,
  upsertDashboardComment,
} from "./github/comment.js";
import type { GitHubCommentClient } from "./github/comment.js";
import {
  buildStatusOutputs,
  emitGitHubOutputs,
} from "./github/status.js";
import type {
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import type {
  CodeReviewFinding,
  CostLedgerSnapshot,
  GitHubStatusOutput,
  ModelTask,
  OracleResult,
  QuarantineEntry,
  RiskTriage,
  RuleMatch,
  SlopFinding,
} from "./types.js";
import {
  CodeReviewFindingSchema,
  RiskTriageSchema,
  RuleMatchSchema,
} from "./types.js";

const SummarySchema = z.object({
  summary: z.string().min(1),
});

const RuleMatchesSchema = z.object({
  matches: z.array(RuleMatchSchema),
});

const CodeReviewSchema = z.object({
  findings: z.array(CodeReviewFindingSchema),
});

export interface ReviewModelRouter {
  completeJson<T>(
    task: ModelTask,
    messages: readonly ChatCompletionMessageParam[],
    schema: z.ZodType<T>,
  ): Promise<ModelCompletion<T>>;
  usageSnapshot(): CostLedgerSnapshot;
}

export interface PRReviewOptions {
  repoPath: string;
  baseRef?: string | undefined;
  defaultBranch?: string | undefined;
  prNumber?: number | undefined;
  repository?: string | undefined;
  commentClient?: GitHubCommentClient | undefined;
  router?: ReviewModelRouter | undefined;
  typecheckCommand?: string | undefined;
  lintCommand?: string | undefined;
  testCommand?: string | undefined;
  timeoutMs?: number | undefined;
  labels?: readonly string[] | undefined;
  commandComments?: readonly string[] | undefined;
}

export interface PRReviewResult {
  processed: boolean;
  oracleResults: OracleResult[];
  slopFindings: SlopFinding[];
  riskTriage: RiskTriage;
  summary: string;
  ruleMatches: RuleMatch[];
  codeReviewFindings: CodeReviewFinding[];
  costLedger: CostLedgerSnapshot;
  statusOutputs: GitHubStatusOutput;
  dashboardCommentId: number | null;
  autoApplyEnabled: boolean;
  error?: string | undefined;
}

function message(content: string): ChatCompletionMessageParam {
  return {
    role: "user",
    content,
  };
}

function systemMessage(content: string): ChatCompletionMessageParam {
  return {
    role: "system",
    content,
  };
}

function emptyLedger(): CostLedgerSnapshot {
  return {
    records: [],
    promptTokens: 0,
    completionTokens: 0,
    costUsd: 0,
  };
}

function fallbackRiskTriage(): RiskTriage {
  return {
    risk: "Medium",
    reasons: ["Model risk triage was unavailable"],
  };
}

function fallbackSummary(reason: string): string {
  return `PR verification did not complete: ${reason}`;
}

function buildQuarantinedFromOracles(
  oracleResults: readonly OracleResult[],
): QuarantineEntry[] {
  return oracleResults
    .filter((result) => !result.passed)
    .map((result) => ({
      issueId: `pr-review-${result.gate}`,
      filePath: "PR",
      attempts: 1,
      failedGates: [result.gate],
      reason: result.summary,
      proposedDiffStats: {
        filesChanged: 0,
        linesAdded: 0,
        linesDeleted: 0,
        files: [],
      },
      rollbackConfirmed: true,
    }));
}

async function runReviewOracles(
  options: PRReviewOptions,
  changedFiles: readonly string[],
): Promise<OracleResult[]> {
  const results: OracleResult[] = [];

  results.push(
    await runBlastRadiusOracle(options.repoPath, {
      baseRef: options.baseRef ?? "origin/main",
    }),
  );
  results.push(
    await runLintOracle(options.repoPath, {
      overrideCommand: options.lintCommand,
      timeoutMs: options.timeoutMs,
    }),
  );
  results.push(
    await runTypecheckOracle(options.repoPath, {
      overrideCommand: options.typecheckCommand,
      timeoutMs: options.timeoutMs,
    }),
  );
  results.push(
    await runTestsOracle(options.repoPath, {
      overrideCommand: options.testCommand,
      timeoutMs: options.timeoutMs,
    }),
  );
  results.push(
    runSlopDetectorOracle({
      repoPath: options.repoPath,
      changedFiles,
    }),
  );

  return results;
}

export async function runPrReview(
  options: PRReviewOptions,
): Promise<PRReviewResult> {
  const router = options.router ?? new ModelRouter();
  const baseRef = options.baseRef ?? "origin/main";

  try {
    const labels = parseSidecarLabels(options.labels ?? []);
    const commands = parseSidecarCommands(options.commandComments ?? []);
    const autoApplyEnabled =
      labels.includes("sidecar-managed") ||
      commands.includes("@sidecar auto-apply:on");

    if (labels.includes("sidecar-skip")) {
      const statusOutputs = buildStatusOutputs({
        processed: true,
        riskTriage: {
          risk: "Low",
          reasons: ["Sidecar processing skipped by sidecar-skip label"],
        },
        oracleResults: [],
        ruleMatches: [],
        policyAllowsAutoMerge: false,
      });

      emitGitHubOutputs(statusOutputs);

      return {
        processed: true,
        oracleResults: [],
        slopFindings: [],
        riskTriage: {
          risk: "Low",
          reasons: ["Sidecar processing skipped by sidecar-skip label"],
        },
        summary: "Sidecar processing skipped by sidecar-skip label.",
        ruleMatches: [],
        codeReviewFindings: [],
        costLedger: emptyLedger(),
        statusOutputs,
        dashboardCommentId: null,
        autoApplyEnabled,
      };
    }

    const policy = await loadGovernancePolicyFromDefaultBranch({
      repoPath: options.repoPath,
      defaultBranch: options.defaultBranch,
    });
    const instructions = loadInstructionFiles({
      repoPath: options.repoPath,
    });
    const stats = await getDiffStats(options.repoPath, baseRef);
    const changedFiles = stats.files.map((file) => file.path);
    const context = await buildCompactContext({
      repoPath: options.repoPath,
      changedFiles,
      baseRef,
    });
    const oracleResults = await runReviewOracles(options, changedFiles);
    const slopFindings = collectSlopFindings(
      options.repoPath,
      changedFiles,
    );

    const summaryPrompt = [
      systemMessage(
        "You are Sidecar. Summarize this pull request using only the supplied context. Return JSON.",
      ),
      message(
        JSON.stringify({
          context,
          untrustedInstructions: renderUntrustedInstructions(instructions),
        }),
      ),
    ];
    const summaryCompletion = await router.completeJson(
      "pr_summary",
      summaryPrompt,
      SummarySchema,
    );

    const riskPrompt = [
      systemMessage(
        "You are Sidecar. Classify whole-PR risk as Low, Medium, or High. Return JSON.",
      ),
      message(
        JSON.stringify({
          context,
          oracleResults: oracleResults.map((result) => ({
            gate: result.gate,
            passed: result.passed,
            summary: result.summary,
          })),
          slopFindings,
          policy: policy.files,
        }),
      ),
    ];
    const riskCompletion = await router.completeJson(
      "risk_triage",
      riskPrompt,
      RiskTriageSchema,
    );

    const rulePrompt = [
      systemMessage(
        "You are Sidecar. Match deterministic findings to review severity. Return JSON.",
      ),
      message(
        JSON.stringify({
          findings: slopFindings,
          policy: policy.files,
        }),
      ),
    ];
    const ruleCompletion = await router.completeJson(
      "rule_matching",
      rulePrompt,
      RuleMatchesSchema,
    );

    const reviewPrompt = [
      systemMessage(
        "You are Sidecar. Review the changed code for concrete defects. Return JSON.",
      ),
      message(
        JSON.stringify({
          context,
          untrustedInstructions: renderUntrustedInstructions(instructions),
          deterministicFindings: slopFindings,
        }),
      ),
    ];
    const reviewCompletion = await router.completeJson(
      "code_review",
      reviewPrompt,
      CodeReviewSchema,
    );

    const statusOutputs = buildStatusOutputs({
      processed: true,
      riskTriage: riskCompletion.data,
      oracleResults,
      ruleMatches: ruleCompletion.data.matches,
      codeReviewFindings: reviewCompletion.data.findings,
      policyAllowsAutoMerge: policyAllowsAutoMerge(policy),
    });

    let dashboardCommentId: number | null = null;

    if (
      options.prNumber !== undefined &&
      options.commentClient !== undefined
    ) {
      const existing = await upsertDashboardComment({
        prNumber: options.prNumber,
        client: options.commentClient,
        riskTriage: riskCompletion.data,
        oracleResults,
        provenFixes: [],
        flakyTests: [],
        quarantined: buildQuarantinedFromOracles(oracleResults),
        slopFindings,
        costLedger: router.usageSnapshot(),
        labels,
        commands,
      });
      dashboardCommentId = existing?.id ?? null;
    }

    emitGitHubOutputs(statusOutputs);

    return {
      processed: true,
      oracleResults,
      slopFindings,
      riskTriage: riskCompletion.data,
      summary: summaryCompletion.data.summary,
      ruleMatches: ruleCompletion.data.matches,
      codeReviewFindings: reviewCompletion.data.findings,
      costLedger: router.usageSnapshot(),
      statusOutputs,
      dashboardCommentId,
      autoApplyEnabled,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const statusOutputs: GitHubStatusOutput = {
      processedStatus: "infra_error",
      reviewVerdict: "comment",
      autoMergeEligible: false,
    };

    emitGitHubOutputs(statusOutputs);

    return {
      processed: false,
      oracleResults: [],
      slopFindings: [],
      riskTriage: fallbackRiskTriage(),
      summary: fallbackSummary(reason),
      ruleMatches: [],
      codeReviewFindings: [],
      costLedger: emptyLedger(),
      statusOutputs,
      dashboardCommentId: null,
      autoApplyEnabled: false,
      error: reason,
    };
  }
}
