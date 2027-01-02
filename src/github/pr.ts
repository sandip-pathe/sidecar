import { execa } from "execa";
import type { FixedBranch } from "../types.js";

export interface CommandOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CommandRunner {
  run(
    command: string,
    args: readonly string[],
    cwd: string,
  ): Promise<CommandOutcome>;
}

export const defaultCommandRunner: CommandRunner = {
  async run(command, args, cwd) {
    const result = await execa(command, args, {
      cwd,
      reject: false,
    });

    return {
      exitCode: result.exitCode ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  },
};

export type PullRequestHandoffStatus =
  | "created"
  | "updated"
  | "existing"
  | "unavailable"
  | "failed";

export interface PullRequestHandoffResult {
  status: PullRequestHandoffStatus;
  url?: string | undefined;
  reason?: string | undefined;
}

export interface PullRequestHandoffOptions {
  repoPath: string;
  baseBranch?: string | undefined;
  runner?: CommandRunner | undefined;
}

const DEFAULT_PR_BASE_BRANCH = "main";

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function renderPullRequestBody(
  fixed: FixedBranch,
  baseBranch: string,
): string {
  const oracleRows = fixed.oracleResults
    .map(
      (result) =>
        `| ${escapeTableCell(result.gate)} | ${result.passed ? "PASS" : "FAIL"} | ${escapeTableCell(result.summary)} | ${result.durationMs}ms |`,
    )
    .join("\n");

  const diffStat =
    fixed.diffStats === undefined
      ? `${fixed.filesChanged} file(s)`
      : `${fixed.diffStats.filesChanged} file(s), +${fixed.diffStats.linesAdded}/-${fixed.diffStats.linesDeleted}`;

  const passedCount = fixed.oracleResults.filter(
    (result) => result.passed,
  ).length;

  return [
    "## Sidecar proven fix",
    "",
    `Fix for **${fixed.issueId}** opened automatically after ${passedCount}/${fixed.oracleResults.length} deterministic oracle gates passed.`,
    "",
    "| Field | Value |",
    "|---|---|",
    `| Issue | ${escapeTableCell(fixed.issueId)} |`,
    `| Branch | \`${fixed.branch}\` |`,
    `| Commit | \`${fixed.commitSha}\` |`,
    `| Diff | ${escapeTableCell(diffStat)} |`,
    `| Base | \`${baseBranch}\` |`,
    "",
    "### Five-oracle verification",
    "",
    "| Oracle | Verdict | Summary | Duration |",
    "|---|---|---|---:|",
    oracleRows.length > 0
      ? oracleRows
      : "| — | — | No oracle results recorded | — |",
    "",
    "Merge only after human review. This PR was produced by the Sidecar overnight shift.",
  ].join("\n");
}

interface GhPullRequestRecord {
  number?: unknown;
  url?: unknown;
}

function parseOpenPullRequests(stdout: string): GhPullRequestRecord[] {
  try {
    const parsed = JSON.parse(stdout) as unknown;

    return Array.isArray(parsed)
      ? parsed.filter(
          (entry): entry is GhPullRequestRecord =>
            typeof entry === "object" && entry !== null,
        )
      : [];
  } catch {
    return [];
  }
}

function extractFirstUrl(text: string): string | undefined {
  const match = /https:\/\/[^\s"']+/g.exec(text.trim());

  return match === null ? undefined : match[0];
}

function tryParseJson(stdout: string): unknown {
  try {
    return JSON.parse(stdout) as unknown;
  } catch {
    return undefined;
  }
}

function extractViewUrl(stdout: string): string | undefined {
  const parsed = tryParseJson(stdout);

  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "url" in parsed &&
    typeof (parsed as { url?: unknown }).url === "string"
  ) {
    const url = (parsed as { url: string }).url;

    return url.length > 0 ? url : undefined;
  }

  return extractFirstUrl(stdout);
}

export function pullRequestUrl(
  result: PullRequestHandoffResult,
): string | undefined {
  return result.status === "unavailable" || result.status === "failed"
    ? undefined
    : result.url;
}

export async function openOrUpdatePullRequest(
  fixed: FixedBranch,
  options: PullRequestHandoffOptions,
): Promise<PullRequestHandoffResult> {
  const runner = options.runner ?? defaultCommandRunner;
  const baseBranch = options.baseBranch ?? DEFAULT_PR_BASE_BRANCH;
  const repoPath = options.repoPath;

  const ghCheck = await runner.run("gh", ["--version"], repoPath);

  if (ghCheck.exitCode !== 0) {
    return {
      status: "unavailable",
      reason: "gh CLI is not installed or not authenticated",
    };
  }

  const push = await runner.run(
    "git",
    ["push", "-u", "origin", fixed.branch],
    repoPath,
  );

  if (push.exitCode !== 0) {
    return {
      status: "failed",
      reason: `git push failed: ${push.stderr.trim()}`,
    };
  }

  const body = renderPullRequestBody(fixed, baseBranch);
  const list = await runner.run(
    "gh",
    [
      "pr",
      "list",
      "--head",
      fixed.branch,
      "--state",
      "open",
      "--json",
      "number,url",
    ],
    repoPath,
  );

  if (list.exitCode === 0) {
    const open = parseOpenPullRequests(list.stdout);
    const existing = open.find(
      (record) =>
        typeof record.number === "number" && typeof record.url === "string",
    );

    if (
      existing !== undefined &&
      typeof existing.number === "number" &&
      typeof existing.url === "string"
    ) {
      const edit = await runner.run(
        "gh",
        [
          "pr",
          "edit",
          String(existing.number),
          "--body",
          body,
        ],
        repoPath,
      );

      if (edit.exitCode !== 0) {
        return {
          status: "existing",
          url: existing.url,
          reason: `gh pr edit failed: ${edit.stderr.trim()}`,
        };
      }

      return { status: "updated", url: existing.url };
    }
  }

  const create = await runner.run(
    "gh",
    [
      "pr",
      "create",
      "--head",
      fixed.branch,
      "--base",
      baseBranch,
      "--title",
      `Sidecar fix: ${fixed.issueId}`,
      "--body",
      body,
    ],
    repoPath,
  );

  if (create.exitCode !== 0) {
    return {
      status: "failed",
      reason: `gh pr create failed: ${create.stderr.trim()}`,
    };
  }

  const createdUrl = extractFirstUrl(create.stdout);

  if (createdUrl !== undefined) {
    return { status: "created", url: createdUrl };
  }

  const view = await runner.run(
    "gh",
    ["pr", "view", fixed.branch, "--json", "url"],
    repoPath,
  );

  if (view.exitCode === 0) {
    const viewUrl = extractViewUrl(view.stdout);

    if (viewUrl !== undefined) {
      return { status: "created", url: viewUrl };
    }
  }

  return {
    status: "created",
    reason: "pull request created but its URL could not be captured",
  };
}

export async function attachPullRequestToFixedBranches(
  branches: readonly FixedBranch[],
  options: PullRequestHandoffOptions,
): Promise<FixedBranch[]> {
  const attached: FixedBranch[] = [];

  for (const fixed of branches) {
    if (fixed.prUrl !== undefined) {
      attached.push(fixed);
      continue;
    }

    const handoff = await openOrUpdatePullRequest(fixed, options);
    const url = pullRequestUrl(handoff);

    attached.push(
      url === undefined
        ? fixed
        : { ...fixed, prUrl: url },
    );
  }

  return attached;
}
