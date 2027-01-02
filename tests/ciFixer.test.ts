import { afterEach, describe, expect, it, vi } from "vitest";
import {
  analyzeCiLog,
  assertAllOraclesPassed,
  buildTestRerunCommand,
  createCIFixContext,
  createIssueFromFailure,
  decodeLogBuffer,
  runCiFixer,
} from "../src/ciFixer.js";
import type { CIFixContext, CIFixOptions } from "../src/ciFixer.js";
import type { GitHubCommentClient } from "../src/github/comment.js";
import type { GitAttemptSnapshot, GitCommitInfo } from "../src/git.js";
import type {
  CompactLLMContext,
  DiffStats,
  GateName,
  OracleResult,
  PatchProposal,
} from "../src/types.js";

afterEach(() => vi.unstubAllEnvs());

const emptyDiffStats: DiffStats = {
  filesChanged: 0,
  linesAdded: 0,
  linesDeleted: 0,
  files: [],
};

const snapshot: GitAttemptSnapshot = {
  repoPath: "D:/repo",
  issueId: "ci-fix",
  branch: "feature",
  baseBranch: "feature",
  baseCommit: "base",
  untrackedBefore: [],
};

const sidecarCommit: GitCommitInfo = {
  sha: "sidecar-sha",
  authorName: "Sidecar Bot",
  authorEmail: "sidecar@example.com",
  committerName: "Sidecar Bot",
  committerEmail: "sidecar@example.com",
  subject: "sidecar: fix CI",
};

const humanCommit: GitCommitInfo = {
  sha: "human-sha",
  authorName: "Human Developer",
  authorEmail: "human@example.com",
  committerName: "Human Developer",
  committerEmail: "human@example.com",
  subject: "human change",
};

function oracleResult(
  gate: GateName,
  passed = true,
): OracleResult {
  return {
    gate,
    passed,
    status: passed ? "pass" : "fail",
    durationMs: 1,
    summary: passed ? `${gate} passed` : `${gate} failed`,
  };
}

function allOracles(passed = true): OracleResult[] {
  return [
    oracleResult("blast_radius", passed),
    oracleResult("lint", passed),
    oracleResult("typecheck", passed),
    oracleResult("tests", passed),
    oracleResult("slop_detector", passed),
  ];
}

const proposal: PatchProposal = {
  summary: "Fix the failure",
  edits: [
    {
      path: "src/example.ts",
      content: "export const fixed = true;\n",
    },
  ],
  rationale: "The deterministic fix addresses the failure.",
};

interface MockContextOverrides {
  log?: string;
  rerunPassed?: boolean;
  latestCommit?: GitCommitInfo;
  consecutiveSidecarCommits?: number;
  oracleResults?: OracleResult[];
  slopBaseline?: string[];
  currentBranch?: string;
  allowHumanHead?: boolean;
}

function createMockContext(
  overrides: MockContextOverrides = {},
): { context: CIFixContext; calls: Record<string, number> } {
  const calls: {
    propose: number;
    applyPatch: number;
    commit: number;
    push: number;
    rollback: number;
  } = {
    propose: 0,
    applyPatch: 0,
    commit: 0,
    push: 0,
    rollback: 0,
  };

  const context: CIFixContext = {
    async assertCleanWorkingTree() {},
    async assertNotDefaultBranch() {},
    async loadLog() {
      return overrides.log ?? "";
    },
    analyzeLog(log: string) {
      return analyzeCiLog(log);
    },
    async rerunFailingTests() {
      return overrides.rerunPassed ?? false;
    },
    async getLatestCommit() {
      return overrides.latestCommit ?? sidecarCommit;
    },
    async countConsecutiveSidecarCommits() {
      return overrides.consecutiveSidecarCommits ?? 0;
    },
    async captureSnapshot() {
      return snapshot;
    },
    async captureSlopBaseline() {
      return [...(overrides.slopBaseline ?? [])];
    },
    async getDiffStats() {
      return emptyDiffStats;
    },
    async propose() {
      calls.propose += 1;
      return {
        proposal,
        usage: { promptTokens: 10, completionTokens: 20 },
        latencyMs: 1,
        modelId: "strong-model",
      };
    },
    async applyPatch() {
      calls.applyPatch += 1;
      return ["src/example.ts"];
    },
    async runOracles() {
      return overrides.oracleResults ?? allOracles(true);
    },
    async commit() {
      calls.commit += 1;
      return "new-commit-sha";
    },
    async getCurrentBranch() {
      return overrides.currentBranch ?? snapshot.branch;
    },
    async push() {
      calls.push += 1;
    },
    async rollback() {
      calls.rollback += 1;
    },
    async buildCompactContext(): Promise<CompactLLMContext> {
      return {
        diff: "",
        logTail: "",
        importedContext: "",
        truncated: false,
      };
    },
  };

  return { context, calls };
}

function optionsWithContext(
  context: CIFixContext,
  overrides: Partial<CIFixOptions> = {},
): CIFixOptions {
  return {
    repoPath: "D:/repo",
    context,
    ...overrides,
  };
}

class RecordingCommentClient implements GitHubCommentClient {
  public readonly updated: string[] = [];

  public async listComments() {
    return [
      {
        id: 88,
        body: "<!-- sidecar-dashboard -->\nold dashboard",
      },
    ];
  }

  public async createComment(_prNumber: number, body: string): Promise<void> {
    this.updated.push(body);
  }

  public async updateComment(_id: number, body: string): Promise<void> {
    this.updated.push(body);
  }
}

describe("CI fixer", () => {
  it("reports actionable key guidance when the model provider is unconfigured", () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("FIREWORKS_API_KEY", "");

    expect(() => createCIFixContext({ repoPath: "D:/repo" })).toThrow(
      /OPENAI_API_KEY/,
    );
  });

  it("uses fixture-specific slop baselines and branches", async () => {
    const { context } = createMockContext({
      slopBaseline: ["existing-fingerprint"],
      currentBranch: "review-branch",
    });

    await expect(context.captureSlopBaseline()).resolves.toEqual([
      "existing-fingerprint",
    ]);
    await expect(context.getCurrentBranch()).resolves.toBe("review-branch");
  });

  it("parses failing tests and infrastructure errors", () => {
    const analysis = analyzeCiLog(
      [
        "FAIL tests/example.test.ts > describe > test",
        "Error: ERR_CONNECTION_RESET while downloading dependencies",
      ].join("\n"),
    );

    expect(analysis.failingTests).toEqual([
      "tests/example.test.ts > describe > test",
    ]);
    expect(analysis.infraError).not.toBeNull();
  });

  it("keeps dotted test filenames intact when creating an issue from a failure", () => {
    const issue = createIssueFromFailure(
      "tests/github.status.test.ts > three-signal GitHub status output > writes outputs",
    );

    expect(issue.filePath).toBe("tests/github.status.test.ts");
    expect(issue.message).toContain("tests/github.status.test.ts");
  });

  it("decodes UTF-16LE CI logs with a BOM and with PowerShell null-byte padding", () => {
    const log = "FAIL tests/github.status.test.ts > suite > test\n";
    const withBom = Buffer.from(`\uFEFF${log}`, "utf16le");
    const withoutBom = Buffer.from(log, "utf16le");
    const utf8 = Buffer.from(log, "utf8");

    expect(withBom[0]).toBe(0xff);
    expect(withBom[1]).toBe(0xfe);
    expect(decodeLogBuffer(withBom)).toBe(log);
    expect(decodeLogBuffer(withoutBom)).toBe(log);
    expect(decodeLogBuffer(utf8)).toBe(log);
    expect(analyzeCiLog(decodeLogBuffer(withBom)).failingTests).toEqual([
      "tests/github.status.test.ts > suite > test",
    ]);
  });

  it("requires all five deterministic oracles before a commit", () => {
    expect(() => assertAllOraclesPassed(allOracles(true))).not.toThrow();
    expect(() =>
      assertAllOraclesPassed(allOracles(true).slice(0, 4)),
    ).toThrow("Missing required oracle result");
    expect(() =>
      assertAllOraclesPassed([
        ...allOracles(true).slice(0, 3),
        oracleResult("tests", false),
        oracleResult("slop_detector", true),
      ]),
    ).toThrow("Oracle tests failed");
  });

  it("builds targeted rerun commands for Vitest and Jest", () => {
    expect(
      buildTestRerunCommand(
        "npm run test:vitest",
        "tests/example.test.ts > describe > test",
      ),
    ).toBe(
      'npx vitest run tests/example.test.ts --testNamePattern="describe > test"',
    );
    expect(
      buildTestRerunCommand(
        "npm run test:jest",
        "tests/example.test.ts > test",
      ),
    ).toBe('npx jest tests/example.test.ts --testNamePattern="test"');
    expect(buildTestRerunCommand("npm test", "unknown test")).toBe(
      "npm test",
    );
  });

  it("classifies a test as flaky when it passes on rerun and never calls the LLM", async () => {
    const { context, calls } = createMockContext({
      log: "FAIL tests/flaky.test.ts > flaky test",
      rerunPassed: true,
    });
    const result = await runCiFixer(optionsWithContext(context));

    expect(result.status).toBe("flaky");
    expect(result.flakyTests).toEqual(["tests/flaky.test.ts > flaky test"]);
    expect(result.reason).toContain("passed on rerun");
    expect(calls.propose).toBe(0);
    expect(calls.commit).toBe(0);
    expect(calls.push).toBe(0);
  });

  it("blocks an unverified commit and rolls the patch back", async () => {
    const { context, calls } = createMockContext({
      log: "FAIL tests/real.test.ts > real test",
      rerunPassed: false,
      oracleResults: allOracles(false),
    });
    const result = await runCiFixer(optionsWithContext(context));

    expect(result.status).toBe("failed");
    expect(result.reason).toContain("Oracle blast_radius failed");
    expect(result.oracleResults).toHaveLength(5);
    expect(result.quarantined[0]?.reason).toContain(
      "Oracle blast_radius failed",
    );
    expect(calls.rollback).toBe(1);
    expect(calls.commit).toBe(0);
    expect(calls.push).toBe(0);
    expect(result.statusOutputs.reviewVerdict).toBe("request_changes");
  });

  it("stops when the latest commit is human-authored unless explicitly invoked", async () => {
    const { context, calls } = createMockContext({
      log: "FAIL tests/real.test.ts > real test",
      rerunPassed: false,
      latestCommit: humanCommit,
      consecutiveSidecarCommits: 0,
    });
    const result = await runCiFixer(optionsWithContext(context));

    expect(result.status).toBe("skipped");
    expect(result.reason).toContain("Latest commit is from a human");
    expect(calls.propose).toBe(0);
    expect(calls.commit).toBe(0);
    expect(calls.push).toBe(0);

    const explicit = await runCiFixer(
      optionsWithContext(context, { allowHumanHead: true }),
    );

    expect(explicit.status).not.toBe("skipped");
  });

  it("respects the two-consecutive-Sidecar-commit cap", async () => {
    const { context, calls } = createMockContext({
      log: "FAIL tests/real.test.ts > real test",
      rerunPassed: false,
      latestCommit: sidecarCommit,
      consecutiveSidecarCommits: 2,
    });
    const result = await runCiFixer(optionsWithContext(context));

    expect(result.status).toBe("skipped");
    expect(result.reason).toContain("Sidecar commit cap reached (2/2)");
    expect(calls.propose).toBe(0);
    expect(calls.commit).toBe(0);
    expect(calls.push).toBe(0);
  });

  it("commits and pushes only after all five oracles pass", async () => {
    const { context, calls } = createMockContext({
      log: "FAIL tests/real.test.ts > real test",
      rerunPassed: false,
      oracleResults: allOracles(true),
    });
    const result = await runCiFixer(optionsWithContext(context));

    expect(result.status).toBe("fixed");
    expect(result.commitSha).toBe("new-commit-sha");
    expect(result.oracleResults).toHaveLength(5);
    expect(calls.commit).toBe(1);
    expect(calls.push).toBe(1);
    expect(result.statusOutputs.processedStatus).toBe("pass");
    expect(result.statusOutputs.reviewVerdict).toBe("approve");
  });

  it("updates the living dashboard after a verified CI fix", async () => {
    const { context } = createMockContext({
      log: "FAIL tests/real.test.ts > real test",
      rerunPassed: false,
      oracleResults: allOracles(true),
    });
    const commentClient = new RecordingCommentClient();

    const result = await runCiFixer({
      repoPath: "D:/repo",
      context,
      prNumber: 12,
      repository: "owner/repo",
      commentClient,
    });

    expect(result.status).toBe("fixed");
    expect(commentClient.updated).toHaveLength(1);
    expect(commentClient.updated[0]).toContain("### Proven Fixes");
    expect(commentClient.updated[0]).toContain("new-commit-sha");
    expect(commentClient.updated[0]).toContain("## Transparent Cost Ledger");
  });
});
