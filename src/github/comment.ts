import { execa } from "execa";
import { compareStrings } from "../compare.js";
import type {
  CostLedgerSnapshot,
  FixedBranch,
  OracleResult,
  QuarantineEntry,
  RiskTriage,
  SlopFinding,
} from "../types.js";

export const SIDECAR_DASHBOARD_MARKER = "<!-- sidecar-dashboard -->";
export const SIDECAR_DISMISSED_METADATA_PREFIX =
  "<!-- sidecar-dismissed: ";

export interface GitHubComment {
  id: number;
  body: string;
}

export interface GitHubCommentClient {
  listComments(prNumber: number): Promise<GitHubComment[]>;
  createComment(prNumber: number, body: string): Promise<void>;
  updateComment(commentId: number, body: string): Promise<void>;
}

export interface GhCommentClientOptions {
  repository: string;
}

export class GhCommentClient implements GitHubCommentClient {
  public constructor(private readonly options: GhCommentClientOptions) {}

  public async listComments(prNumber: number): Promise<GitHubComment[]> {
    const comments: GitHubComment[] = [];
    let page = 1;

    while (true) {
      const result = await execa(
        "gh",
        [
          "api",
          `repos/${this.options.repository}/issues/${prNumber}/comments`,
          "--method",
          "GET",
          "-f",
          "per_page=100",
          "-f",
          `page=${page}`,
        ],
        {
          reject: false,
        },
      );

      if (result.exitCode !== 0) {
        throw new Error(`gh api failed: ${result.stderr.trim()}`);
      }

      const parsed = JSON.parse(result.stdout) as GitHubComment[];

      if (!Array.isArray(parsed)) {
        return comments;
      }

      comments.push(...parsed);

      if (parsed.length < 100) {
        return comments;
      }

      page += 1;
    }
  }

  public async createComment(
    prNumber: number,
    body: string,
  ): Promise<void> {
    const result = await execa(
      "gh",
      [
        "api",
        `repos/${this.options.repository}/issues/${prNumber}/comments`,
        "--method",
        "POST",
        "-f",
        `body=${body}`,
      ],
      {
        reject: false,
      },
    );

    if (result.exitCode !== 0) {
      throw new Error(`gh api failed: ${result.stderr.trim()}`);
    }
  }

  public async updateComment(
    commentId: number,
    body: string,
  ): Promise<void> {
    const result = await execa(
      "gh",
      [
        "api",
        `repos/${this.options.repository}/issues/comments/${commentId}`,
        "--method",
        "PATCH",
        "-f",
        `body=${body}`,
      ],
      {
        reject: false,
      },
    );

    if (result.exitCode !== 0) {
      throw new Error(`gh api failed: ${result.stderr.trim()}`);
    }
  }
}

export interface DashboardCommentInput {
  riskTriage: RiskTriage;
  oracleResults: readonly OracleResult[];
  provenFixes: readonly FixedBranch[];
  flakyTests: readonly string[];
  quarantined: readonly QuarantineEntry[];
  slopFindings: readonly SlopFinding[];
  costLedger: CostLedgerSnapshot;
  dismissedFindingIds?: readonly string[] | undefined;
  labels?: readonly string[] | undefined;
  commands?: readonly string[] | undefined;
}

export interface UpsertDashboardCommentInput
  extends DashboardCommentInput {
  prNumber: number;
  client: GitHubCommentClient;
  commandComments?: readonly string[] | undefined;
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function formatUsd(value: number): string {
  return `$${value.toFixed(6)}`;
}

export function parseDismissCommands(
  comments: readonly string[],
): string[] {
  const ids = new Set<string>();

  for (const comment of comments) {
    for (const match of comment.matchAll(
      /@sidecar\s+dismiss\s+([A-Za-z0-9._:-]+)/gi,
    )) {
      const id = match[1];
      if (id !== undefined) {
        ids.add(id);
      }
    }
  }

  return Array.from(ids).sort(compareStrings);
}

export function parseDismissedMetadata(body: string): string[] {
  const match = /<!--\s*sidecar-dismissed:\s*(\[.*?\])\s*-->/s.exec(body);

  if (match?.[1] === undefined) {
    return [];
  }

  try {
    const parsed = JSON.parse(match[1]) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === "string")
      : [];
  } catch {
    return [];
  }
}

export function parseSidecarCommands(
  comments: readonly string[],
): string[] {
  const commands = new Set<string>();

  for (const comment of comments) {
    for (const match of comment.matchAll(
      /@sidecar\s+(review|fix(?:\s+CI)?|auto-apply:(?:on|off))/gi,
    )) {
      const command = match[0]?.trim().toLowerCase();
      if (command !== undefined) {
        commands.add(command);
      }
    }
  }

  return Array.from(commands).sort(compareStrings);
}

export function parseSidecarLabels(labels: readonly string[]): string[] {
  return labels
    .map((label) => label.trim().toLowerCase())
    .filter((label) => label === "sidecar-skip" || label === "sidecar-managed")
    .sort(compareStrings);
}

export function filterDismissedFindings(
  findings: readonly SlopFinding[],
  dismissedFindingIds: readonly string[],
): SlopFinding[] {
  const dismissed = new Set(dismissedFindingIds);
  return findings.filter((finding) => !dismissed.has(finding.fingerprint));
}

export function renderDashboardComment(
  input: DashboardCommentInput,
): string {
  const dismissed = new Set(input.dismissedFindingIds ?? []);
  const activeFindings = input.slopFindings.filter(
    (finding) => !dismissed.has(finding.fingerprint),
  );
  const dismissedCount =
    input.slopFindings.length - activeFindings.length;

  const verificationRows = input.oracleResults
    .map(
      (result) =>
        `| ${escapeTableCell(result.gate)} | ${result.passed ? "PASS" : "FAIL"} | ${escapeTableCell(result.summary)} | ${result.durationMs}ms |`,
    )
    .join("\n");

  const provenRows = input.provenFixes
    .map(
      (fix) =>
        `| ${escapeTableCell(fix.issueId)} | ${escapeTableCell(fix.branch)} | ${escapeTableCell(fix.commitSha)} | ${fix.filesChanged} |`,
    )
    .join("\n");

  const flakyRows = input.flakyTests
    .map((test) => `| ${escapeTableCell(test)} | passed on rerun |`)
    .join("\n");

  const quarantinedRows = input.quarantined
    .map(
      (item) =>
        `| ${escapeTableCell(item.issueId)} | ${escapeTableCell(item.failedGates.join(", "))} | ${escapeTableCell(item.reason)} |`,
    )
    .join("\n");

  const slopRows = activeFindings
    .map(
      (finding) =>
        `| ${escapeTableCell(finding.ruleId)} | ${escapeTableCell(`${finding.filePath}:${finding.line}`)} | ${escapeTableCell(finding.message)} |`,
    )
    .join("\n");

  const costRows = input.costLedger.records
    .map(
      (record) =>
        `| ${escapeTableCell(record.task)} | ${escapeTableCell(record.tier)} | ${escapeTableCell(record.modelId)} | ${record.promptTokens} | ${record.completionTokens} | ${formatUsd(record.costUsd)} |`,
    )
    .join("\n");

  const labels = input.labels ?? [];
  const commands = input.commands ?? [];
  const autoApplyEnabled =
    labels.includes("sidecar-managed") ||
    commands.includes("@sidecar auto-apply:on");

  const sections: string[] = [
    SIDECAR_DASHBOARD_MARKER,
    "# Sidecar PR Verification",
    "",
    `**Risk Triage:** ${input.riskTriage.risk}`,
    "",
    "## Deterministic Verification",
    "",
    "| Oracle | Verdict | Summary | Duration |",
    "|---|---|---|---:|",
    verificationRows.length > 0 ? verificationRows : "| — | — | No oracle results | — |",
    "",
    "### Proven Fixes",
    "",
    "| Issue | Branch | Commit | Files |",
    "|---|---|---|---:|",
    provenRows.length > 0 ? provenRows : "| — | — | — | — |",
    "",
    "### Flaky Tests",
    "",
    "| Test | Reason |",
    "|---|---|",
    flakyRows.length > 0 ? flakyRows : "| — | — |",
    "",
    "### Quarantined",
    "",
    "| Issue | Failed gates | Exact reason |",
    "|---|---|---|",
    quarantinedRows.length > 0 ? quarantinedRows : "| — | — | — |",
    "",
    "## AI Slop Caught",
    "",
    "| Rule | Location | Finding |",
    "|---|---|---|",
    slopRows.length > 0 ? slopRows : "| — | — | — |",
    "",
    dismissedCount > 0 ? `_${dismissedCount} dismissed finding(s) hidden._` : "",
    "",
    "## Transparent Cost Ledger",
    "",
    "| Task | Tier | Model | Prompt tokens | Completion tokens | Estimated USD |",
    "|---|---|---|---:|---:|---:|",
    costRows.length > 0 ? costRows : "| — | — | — | 0 | 0 | $0.000000 |",
    "",
    `**Run totals:** ${input.costLedger.promptTokens} prompt tokens, ${input.costLedger.completionTokens} completion tokens, ${formatUsd(input.costLedger.costUsd)} estimated USD.`,
    "",
    "## PR Controls",
    "",
    `**Labels:** ${labels.length > 0 ? labels.join(", ") : "—"}`,
    `**Commands:** ${commands.length > 0 ? commands.join(", ") : "—"}`,
    `**Auto-apply:** ${autoApplyEnabled ? "on" : "off"}`,
    "",
    `${SIDECAR_DISMISSED_METADATA_PREFIX}${JSON.stringify(Array.from(dismissed).sort(compareStrings))} -->`,
  ];

  return sections.join("\n");
}

export async function upsertDashboardComment(
  input: UpsertDashboardCommentInput,
): Promise<GitHubComment | null> {
  const comments = await input.client.listComments(input.prNumber);
  const existing = comments.find((comment) =>
    comment.body.includes(SIDECAR_DASHBOARD_MARKER),
  );
  const commandComments = input.commandComments ?? comments.map((c) => c.body);
  const dismissedIds = Array.from(
    new Set([
      ...(input.dismissedFindingIds ?? []),
      ...parseDismissedMetadata(existing?.body ?? ""),
      ...parseDismissCommands(commandComments),
    ]),
  ).sort(compareStrings);

  const body = renderDashboardComment({
    ...input,
    dismissedFindingIds: dismissedIds,
  });

  if (existing === undefined) {
    await input.client.createComment(input.prNumber, body);
    return null;
  }

  await input.client.updateComment(existing.id, body);
  return existing;
}
