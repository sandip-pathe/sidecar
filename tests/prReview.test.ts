import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";
import { runPrReview } from "../src/prReview.js";
import type { ReviewModelRouter } from "../src/prReview.js";
import type {
  GitHubComment,
  GitHubCommentClient,
} from "../src/github/comment.js";
import type { ModelCompletion } from "../src/proposer/router.js";
import type {
  CodeReviewFinding,
  CostLedgerSnapshot,
  ModelTask,
  RiskTriage,
  RuleMatch,
} from "../src/types.js";
import type { ZodType } from "zod";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

const temporaryDirs: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirs.splice(0)) {
    cleanupTempDir(directory);
  }
});

class FakeRouter implements ReviewModelRouter {
  public async completeJson<T>(
    task: ModelTask,
    _messages: unknown,
    schema: ZodType<T>,
  ): Promise<ModelCompletion<T>> {
    const data =
      task === "pr_summary"
        ? { summary: "This PR changes one safe function." }
        : task === "risk_triage"
          ? ({
              risk: "Low",
              reasons: ["Small, tested change"],
            } satisfies RiskTriage)
          : task === "rule_matching"
            ? ({
                matches: [],
              } satisfies { matches: RuleMatch[] })
            : ({
                findings: [],
              } satisfies { findings: CodeReviewFinding[] });

    return {
      data: schema.parse(data),
      modelId: task === "code_review" ? "strong-model" : "fast-model",
      tier: task === "code_review" ? "strong" : "fast",
      promptTokens: 10,
      completionTokens: 20,
      costUsd: 0.000005,
      latencyMs: 1,
    };
  }

  public usageSnapshot(): CostLedgerSnapshot {
    return {
      records: [],
      promptTokens: 40,
      completionTokens: 80,
      costUsd: 0.00002,
    };
  }
}

class FakeCommentClient implements GitHubCommentClient {
  public updated: GitHubComment[] = [];
  public created: string[] = [];

  public async listComments(): Promise<GitHubComment[]> {
    return [
      {
        id: 77,
        body: "<!-- sidecar-dashboard -->\nold dashboard",
      },
    ];
  }

  public async createComment(
    _prNumber: number,
    body: string,
  ): Promise<void> {
    this.created.push(body);
  }

  public async updateComment(
    commentId: number,
    body: string,
  ): Promise<void> {
    this.updated.push({ id: commentId, body });
  }
}

describe("PR review integration", () => {
  it("runs deterministic verification, routes model tasks, and updates the living dashboard", async () => {
    const repoPath = createTempDir("sidecar-pr-review-");
    temporaryDirs.push(repoPath);

    await execa("git", ["init", "-b", "main"], { cwd: repoPath });
    await execa("git", ["config", "user.email", "human@example.com"], {
      cwd: repoPath,
    });
    await execa("git", ["config", "user.name", "Human Test"], {
      cwd: repoPath,
    });

    writeRepoFile(
      repoPath,
      "package.json",
      JSON.stringify(
        {
          private: true,
          scripts: {
            typecheck: "node -e \"process.exit(0)\"",
            lint: "node -e \"process.exit(0)\"",
            test: "node -e \"process.exit(0)\"",
          },
        },
        null,
        2,
      ),
    );
    writeRepoFile(
      repoPath,
      ".sidecar/config/merge.md",
      "auto-merge: allow\n",
    );
    writeRepoFile(
      repoPath,
      "src/example.ts",
      "export function example(value: number) {\n  return value + 1;\n}\n",
    );
    writeRepoFile(
      repoPath,
      "tests/example.test.ts",
      'import { example } from "../src/example.js";\nexample(1);\n',
    );
    await execa("git", ["add", "."], { cwd: repoPath });
    await execa("git", ["commit", "-m", "initial"], { cwd: repoPath });
    await execa("git", ["switch", "-c", "feature"], { cwd: repoPath });
    writeRepoFile(
      repoPath,
      "src/example.ts",
      "export function example(value: number) {\n  return value + 2;\n}\n",
    );

    const commentClient = new FakeCommentClient();
    const result = await runPrReview({
      repoPath,
      baseRef: "main",
      defaultBranch: "main",
      prNumber: 12,
      commentClient,
      router: new FakeRouter(),
      labels: ["sidecar-managed"],
      commandComments: ["@sidecar review"],
      typecheckCommand: "node -e \"process.exit(0)\"",
      lintCommand: "node -e \"process.exit(0)\"",
      testCommand: "node -e \"process.exit(0)\"",
    });

    expect(result.processed).toBe(true);
    expect(result.oracleResults).toHaveLength(5);
    expect(result.oracleResults.every((oracle) => oracle.passed)).toBe(true);
    expect(result.riskTriage.risk).toBe("Low");
    expect(result.summary).toContain("safe function");
    expect(result.statusOutputs).toEqual({
      processedStatus: "pass",
      reviewVerdict: "approve",
      autoMergeEligible: true,
    });
    expect(result.dashboardCommentId).toBe(77);
    expect(result.autoApplyEnabled).toBe(true);
    expect(commentClient.updated).toHaveLength(1);
    expect(commentClient.created).toHaveLength(0);
    expect(commentClient.updated[0]?.body).toContain(
      "**Risk Triage:** Low",
    );
    expect(commentClient.updated[0]?.body).toContain(
      "## Transparent Cost Ledger",
    );
    expect(commentClient.updated[0]?.body).toContain("## PR Controls");
    expect(commentClient.updated[0]?.body).toContain("**Auto-apply:** on");
  });
});
