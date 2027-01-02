import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import type { ShiftState } from "../types.js";

export interface ReportRenderOptions {
  reportPath?: string | undefined;
}

const BRIEF_EMOJIS = ["🚀", "✨", "🔧", "🛠️", "🎉", "✅"];

const RULE_LABELS: Record<string, string> = {
  empty_catch: "empty catch block",
  any_cast: "unsafe `as any` cast",
  ts_ignore: "`@ts-ignore` suppression",
  ts_nocheck: "`@ts-nocheck` directive",
  ts_expect_error: "`@ts-expect-error` directive",
  placeholder_return: "placeholder return",
  todo_fixme_stub: "TODO/FIXME stub",
  skipped_test: "skipped test",
  focused_test: "focused test",
  todo_test: "TODO test",
  untested_export: "untested export",
  agentic_security: "agentic security finding",
  python_bare_except: "bare except",
  python_silent_exception: "silently swallowed exception",
  python_type_ignore: "Python type ignore",
  python_noqa: "`# noqa` suppression",
  python_skipped_test: "skipped Python test",
  python_todo_stub: "Python TODO stub",
};

function hashString(value: string): number {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }
  return hash;
}

export function buildReportBrief(state: ShiftState): string {
  const fixed = state.fixedBranches.length;
  const found = Math.max(state.issues.length, fixed + state.quarantined.length);
  const emoji =
    BRIEF_EMOJIS[hashString(state.shiftId) % BRIEF_EMOJIS.length] ?? "✨";
  const foundLabel = found === 1 ? "1 issue was" : `${found} issues were`;
  const fixedLabel = fixed === 1 ? "1 was" : `${fixed} were`;
  return `${foundLabel} found and ${fixedLabel} fixed ${emoji}`;
}

function humanizeRule(ruleId: string): string {
  const label = RULE_LABELS[ruleId];
  if (label !== undefined) {
    return label;
  }
  return ruleId.replace(/[_-]+/g, " ").trim();
}

function capitalize(value: string): string {
  if (value.length === 0) {
    return value;
  }
  return `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
}

export function describeIssueForState(
  state: ShiftState,
  issueId: string,
  fallbackFilePath?: string,
): string {
  const issue = state.issues.find((candidate) => candidate.id === issueId);
  if (issue === undefined) {
    return fallbackFilePath === undefined
      ? issueId
      : `Issue in ${fallbackFilePath}`;
  }
  const label = capitalize(humanizeRule(issue.ruleId));
  const symbol =
    issue.symbol === undefined || issue.symbol.length === 0
      ? ""
      : ` (${issue.symbol})`;
  return `${label} at ${issue.filePath}:${issue.line}${symbol}`;
}

function isReadyForReviewItem(item: string): boolean {
  return (
    item.startsWith("Ready for your review/merge:") ||
    item.startsWith("PR-ready:")
  );
}

function isLegacyAttentionItem(item: string): boolean {
  return (
    item.startsWith("Decision needed: review quarantine for ") ||
    item.startsWith("Decision needed: SonarQube Cloud Quality Gate")
  );
}

export function deriveCarriedOverReviewItems(state: ShiftState): string[] {
  const fixedBranches = state.fixedBranches.map((fixed) => fixed.branch);
  return (state.needsYou ?? []).filter(
    (item) =>
      isReadyForReviewItem(item) &&
      !fixedBranches.some((branch) => item.includes(branch)),
  );
}

export interface SonarReportStatus {
  verdict: "PASSED" | "FAILED" | "NOT CONFIGURED";
  status: string;
  delta: string;
  error?: string | undefined;
}

export function sonarReportStatus(state: ShiftState): SonarReportStatus {
  const sonar = state.sonar;

  if (sonar === undefined || !sonar.configured) {
    return {
      verdict: "NOT CONFIGURED",
      status: "NOT_CONFIGURED",
      delta: "n/a",
    };
  }

  const delta =
    sonar.issueDelta === undefined
      ? "n/a"
      : `${sonar.issueDelta > 0 ? "+" : ""}${sonar.issueDelta}`;

  return {
    verdict: sonar.passed ? "PASSED" : "FAILED",
    status: sonar.status,
    delta,
    ...(sonar.error === undefined ? {} : { error: sonar.error }),
  };
}

export function countSlopFindings(state: ShiftState): number {
  return state.slopCaught.reduce(
    (total, incident) => total + incident.findings.length,
    0,
  );
}

export function heartbeatLabel(cycles: number): string {
  return Array.from({ length: cycles }, (_, index) => `C${index + 1}`).join(
    " · ",
  );
}

export function formatDuration(milliseconds: number): string {
  const safeMs = Math.max(0, milliseconds);

  if (safeMs < 1000) {
    return `${Math.round(safeMs)}ms`;
  }

  const totalSeconds = safeMs / 1000;

  if (totalSeconds < 60) {
    return `${totalSeconds.toFixed(1)}s`;
  }

  const wholeSeconds = Math.round(totalSeconds);
  const minutes = Math.floor(wholeSeconds / 60);
  const seconds = wholeSeconds % 60;

  if (minutes < 60) {
    return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
  }

  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes === 0
    ? `${hours}h`
    : `${hours}h ${remainingMinutes}m`;
}

function trimTrailing(value: string, characters: string): string {
  let end = value.length;
  while (end > 0 && characters.includes(value.charAt(end - 1))) {
    end -= 1;
  }
  return value.slice(0, end);
}

function parseRemoteRepoName(remote: string): string | undefined {
  const trimmed = trimTrailing(remote.trim(), "/").replace(/\.git$/i, "");

  if (trimmed.length === 0) {
    return undefined;
  }

  const urlMatch = /^[a-z+]+:\/\/[^/]+\/(.+)$/i.exec(trimmed);
  const scpMatch = /^[^/@]+@[^/:]+:(.+)$/.exec(trimmed);
  const pathPart = urlMatch?.[1] ?? scpMatch?.[1] ?? trimmed;
  const segments = pathPart.split("/").filter((segment) => segment.length > 0);

  if (segments.length >= 2) {
    return `${segments[segments.length - 2]}/${segments[segments.length - 1]}`;
  }

  return segments[0];
}

function resolveGitExecutable(): string {
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Git\\cmd\\git.exe",
          "C:\\Program Files\\Git\\bin\\git.exe",
          "C:\\Program Files (x86)\\Git\\cmd\\git.exe",
          "C:\\Program Files (x86)\\Git\\bin\\git.exe",
        ]
      : ["/usr/bin/git", "/usr/local/bin/git", "/bin/git"];
  const executable = candidates.find((candidate) => existsSync(candidate));
  if (executable === undefined) {
    throw new Error("git executable not found in a fixed install path");
  }
  return executable;
}

function readOriginRemote(repoPath: string): string | undefined {
  try {
    return execFileSync(
      resolveGitExecutable(),
      ["-C", repoPath, "remote", "get-url", "origin"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      },
    ).trim();
  } catch {
    return undefined;
  }
}

export function resolveRepoDisplayName(repoPath: string): string {
  const remote = readOriginRemote(repoPath);
  const parsed =
    remote === undefined ? undefined : parseRemoteRepoName(remote);
  if (parsed !== undefined) {
    return parsed;
  }

  const trimmedPath = trimTrailing(repoPath, "\\/");
  return basename(trimmedPath) || repoPath;
}

export function buildAgentPrompt(
  state: ShiftState,
  options: ReportRenderOptions = {},
): string {
  const repo = resolveRepoDisplayName(state.repoPath);
  const reportPath =
    options.reportPath ?? join("runs", state.shiftId, "MORNING_REPORT.md");
  const items = deriveNeedsYouItems(state);
  const lines: string[] = [
    `Report: ${reportPath}`,
    `Run ID: ${state.shiftId}`,
    `Repository: ${repo}`,
    "",
    buildReportBrief(state),
    "",
    `Needs human attention (${items.length}):`,
  ];

  if (items.length === 0) {
    lines.push("1. None");
  } else {
    items.forEach((item, index) => {
      lines.push(`${index + 1}. ${item}`);
    });
  }

  lines.push(
    "",
    "help me fix these errors; ask me what you need from me.",
  );

  return lines.join("\n");
}

export function deriveNeedsYouItems(state: ShiftState): string[] {
  const items: string[] = [];

  for (const item of state.needsYou ?? []) {
    if (!isReadyForReviewItem(item) && !isLegacyAttentionItem(item)) {
      items.push(item);
    }
  }

  for (const entry of state.quarantined) {
    items.push(
      `${describeIssueForState(state, entry.issueId, entry.filePath)} — not fixed: ${entry.reason}`,
    );
  }

  if (state.sonar?.configured === true && !state.sonar.passed) {
    items.push(`SonarQube Cloud Quality Gate failed: ${state.sonar.status}`);
  }

  return [...new Set(items)];
}
