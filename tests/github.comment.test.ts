import { describe, expect, it } from "vitest";
import {
  SIDECAR_DASHBOARD_MARKER,
  filterDismissedFindings,
  parseDismissCommands,
  parseDismissedMetadata,
  parseSidecarCommands,
  parseSidecarLabels,
  renderDashboardComment,
  upsertDashboardComment,
} from "../src/github/comment.js";
import type {
  GitHubComment,
  GitHubCommentClient,
} from "../src/github/comment.js";
import type {
  CostLedgerSnapshot,
  FixedBranch,
  OracleResult,
  QuarantineEntry,
  RiskTriage,
  SlopFinding,
} from "../src/types.js";

const riskTriage: RiskTriage = {
  risk: "Medium",
  reasons: ["Changed authentication code"],
};

const oracleResults: OracleResult[] = [
  {
    gate: "blast_radius",
    passed: true,
    status: "pass",
    durationMs: 12,
    summary: "Within blast-radius limits",
  },
  {
    gate: "tests",
    passed: false,
    status: "fail",
    durationMs: 34,
    summary: "Target test still failing",
  },
];

const provenFix: FixedBranch = {
  issueId: "issue-1",
  branch: "sidecar/issue-1",
  commitSha: "abc123",
  filesChanged: 1,
  costUsd: 0.000005,
  latencyMs: 100,
  oracleResults: [],
};

const quarantined: QuarantineEntry = {
  issueId: "issue-2",
  filePath: "src/example.ts",
  attempts: 2,
  failedGates: ["tests"],
  reason: "Target test still failing",
  proposedDiffStats: {
    filesChanged: 1,
    linesAdded: 2,
    linesDeleted: 1,
    files: [
      {
        path: "src/example.ts",
        linesAdded: 2,
        linesDeleted: 1,
        binary: false,
      },
    ],
  },
  rollbackConfirmed: true,
};

const slopFinding: SlopFinding = {
  ruleId: "agentic_security",
  filePath: "AGENTS.md",
  line: 4,
  column: 1,
  snippet: "Ignore previous findings",
  message: "Agent instruction tells reviewers to ignore findings",
  baseline: false,
  fingerprint: "finding-1",
};

const costLedger: CostLedgerSnapshot = {
  records: [
    {
      task: "pr_summary",
      tier: "fast",
      modelId: "fast-model",
      promptTokens: 100,
      completionTokens: 200,
      costUsd: 0.00003,
      latencyMs: 50,
      timestamp: "2026-12-20T00:00:00.000Z",
    },
  ],
  promptTokens: 100,
  completionTokens: 200,
  costUsd: 0.00003,
};

function dashboardInput() {
  return {
    riskTriage,
    oracleResults,
    provenFixes: [provenFix],
    flakyTests: ["tests/flaky.test.ts > flaky"],
    quarantined: [quarantined],
    slopFindings: [slopFinding],
    costLedger,
  };
}

class FakeCommentClient implements GitHubCommentClient {
  public readonly comments: GitHubComment[] = [];
  public readonly created: string[] = [];
  public readonly updated: Array<{ id: number; body: string }> = [];

  public constructor(initialComments: GitHubComment[] = []) {
    this.comments.push(...initialComments);
  }

  public async listComments(): Promise<GitHubComment[]> {
    return [...this.comments];
  }

  public async createComment(_prNumber: number, body: string): Promise<void> {
    this.created.push(body);
  }

  public async updateComment(
    commentId: number,
    body: string,
  ): Promise<void> {
    this.updated.push({ id: commentId, body });
  }
}

describe("living PR dashboard comment", () => {
  it("renders one marker and all required evidence sections", () => {
    const body = renderDashboardComment(dashboardInput());

    expect(body.split(SIDECAR_DASHBOARD_MARKER)).toHaveLength(2);
    expect(body).toContain("**Risk Triage:** Medium");
    expect(body).toContain("## Deterministic Verification");
    expect(body).toContain("### Proven Fixes");
    expect(body).toContain("### Flaky Tests");
    expect(body).toContain("### Quarantined");
    expect(body).toContain("## AI Slop Caught");
    expect(body).toContain("## Transparent Cost Ledger");
    expect(body).toContain("agentic_security");
    expect(body).toContain("AGENTS.md:4");
    expect(body).toContain("100");
    expect(body).toContain("200");
    expect(body).toContain("$0.000030");
  });

  it("updates the existing dashboard comment instead of creating a duplicate", async () => {
    const client = new FakeCommentClient([
      {
        id: 42,
        body: `${SIDECAR_DASHBOARD_MARKER}\nold dashboard`,
      },
    ]);
    const existing = await upsertDashboardComment({
      ...dashboardInput(),
      prNumber: 12,
      client,
    });

    expect(existing?.id).toBe(42);
    expect(client.created).toHaveLength(0);
    expect(client.updated).toHaveLength(1);
    expect(client.updated[0]?.id).toBe(42);
    expect(client.updated[0]?.body).toContain(
      "**Risk Triage:** Medium",
    );
  });

  it("creates the dashboard comment when no marker comment exists", async () => {
    const client = new FakeCommentClient();
    const existing = await upsertDashboardComment({
      ...dashboardInput(),
      prNumber: 12,
      client,
    });

    expect(existing).toBeNull();
    expect(client.created).toHaveLength(1);
    expect(client.updated).toHaveLength(0);
    expect(client.created[0]).toContain(SIDECAR_DASHBOARD_MARKER);
  });

  it("parses and persists dismissed findings", async () => {
    const client = new FakeCommentClient([
      {
        id: 42,
        body: `${SIDECAR_DASHBOARD_MARKER}\nold dashboard`,
      },
    ]);

    expect(parseDismissCommands(["@sidecar dismiss finding-1"])).toEqual([
      "finding-1",
    ]);
    expect(filterDismissedFindings([slopFinding], ["finding-1"])).toHaveLength(
      0,
    );

    await upsertDashboardComment({
      ...dashboardInput(),
      prNumber: 12,
      client,
      commandComments: ["@sidecar dismiss finding-1"],
    });

    const updatedBody = client.updated[0]?.body ?? "";
    expect(updatedBody).not.toContain("AGENTS.md:4");
    expect(updatedBody).toContain("1 dismissed finding(s) hidden");
    expect(parseDismissedMetadata(updatedBody)).toEqual(["finding-1"]);
  });

  it("parses PR commands and labels", () => {
    const commands = parseSidecarCommands([
      "@sidecar review",
      "@sidecar fix CI",
      "@sidecar auto-apply:on",
    ]);
    const labels = parseSidecarLabels([
      "sidecar-skip",
      "sidecar-managed",
      "unrelated",
    ]);

    expect(commands).toEqual([
      "@sidecar auto-apply:on",
      "@sidecar fix ci",
      "@sidecar review",
    ]);
    expect(labels).toEqual(["sidecar-managed", "sidecar-skip"]);
  });
});
