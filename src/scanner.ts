import { createHash } from "node:crypto";
import { isAbsolute, relative } from "node:path";
import { collectSlopFindings } from "./oracles/slopDetector.js";
import { runLintOracle, runTypecheckOracle } from "./oracles/index.js";
import { snapshotFailingTests } from "./oracles/tests.js";
import type {
  BaselineSnapshot,
  DiagnosticFinding,
  IssueCategory,
  IssueItem,
  OracleResult,
  SlopFinding,
} from "./types.js";

export interface ScannerOptions {
  repoPath: string;
  maxIssues?: number | undefined;
  typecheckCommand?: string | undefined;
  lintCommand?: string | undefined;
  testCommand?: string | undefined;
  timeoutMs?: number | undefined;
}

const CATEGORY_PRIORITY: Record<IssueCategory, number> = {
  test: 0,
  typecheck: 1,
  lint: 2,
  slop: 3,
  security: 4,
  "dead-code": 5,
};

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export function stableIssueId(
  category: IssueCategory,
  filePath: string,
  line: number,
  ruleId: string,
  source: string = "local",
): string {
  const raw =
    source === "local"
      ? `${category}:${filePath}:${line}:${ruleId}`
      : `${category}:${filePath}:${line}:${ruleId}:${source}`;
  const hash = createHash("sha256").update(raw).digest("hex").slice(0, 10);
  return `${slugify(category)}-${slugify(filePath)}-${line}-${slugify(ruleId)}-${hash}`;
}

// Deterministic shift-scoped collision suffix: cross-source issues (Sonar vs
// local) can land on the same file/line/rule and therefore the same base ID.
// The first occurrence keeps its stable ID; later duplicates get a suffix that
// is reproducible for a given shift.
export function ensureUniqueIssueIds(
  issues: readonly IssueItem[],
  shiftId: string,
): IssueItem[] {
  const used = new Set<string>();
  const counts = new Map<string, number>();

  return issues.map((issue) => {
    const baseId = issue.id;
    const occurrence = counts.get(baseId) ?? 0;
    counts.set(baseId, occurrence + 1);

    if (occurrence === 0 && !used.has(baseId)) {
      used.add(baseId);
      return issue;
    }

    let suffixIndex = occurrence;
    let candidate: string;
    do {
      const hash = createHash("sha256")
        .update(`${shiftId}:${baseId}:${suffixIndex}`)
        .digest("hex")
        .slice(0, 6);
      candidate = `${baseId}-${hash}`;
      suffixIndex += 1;
    } while (used.has(candidate));

    used.add(candidate);
    return { ...issue, id: candidate };
  });
}

export function normalizeDiagnosticPath(
  repoPath: string,
  filePath: string,
): string {
  const normalized = isAbsolute(filePath)
    ? relative(repoPath, filePath)
    : filePath;

  return normalized.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function parseTypeScriptDiagnostics(
  output: string,
): DiagnosticFinding[] {
  const pattern =
    /^([^\r\n(]+)\((\d+),(\d+)\):[ \t]*(error|warning)[ \t]+(TS\d+):[ \t]*(\S[^\r\n]*)$/;
  const findings: DiagnosticFinding[] = [];

  for (const lineText of output.split(/\r?\n/)) {
    const match = pattern.exec(lineText);

    if (match === null) {
      continue;
    }

    const filePath = match[1]?.trim();
    const line = Number.parseInt(match[2] ?? "1", 10);
    const column = Number.parseInt(match[3] ?? "1", 10);
    const severity = match[4] ?? "error";
    const ruleId = match[5] ?? "ts";
    const message = match[6]?.trim() ?? "";

    if (filePath !== undefined && filePath.length > 0 && message.length > 0) {
      findings.push({
        filePath,
        line: Number.isFinite(line) && line > 0 ? line : 1,
        column: Number.isFinite(column) && column > 0 ? column : 1,
        ruleId: severity === "warning" ? `${ruleId}:warning` : ruleId,
        message,
      });
    }
  }

  return findings;
}

export function parseEslintDiagnostics(output: string): DiagnosticFinding[] {
  const findings: DiagnosticFinding[] = [];
  let currentFile: string | undefined;

  for (const rawLine of output.split(/\r?\n/)) {
    const compact = /:(\d+):(\d+):\s+(error|warning)\s+(\S.*)$/.exec(rawLine);

    if (compact !== null) {
      const filePath = rawLine.slice(0, compact.index).trim();
      const line = Number.parseInt(compact[1] ?? "1", 10);
      const column = Number.parseInt(compact[2] ?? "1", 10);
      const severity = compact[3] ?? "error";
      const rawMessage = compact[4]?.trim() ?? "";
      const ruleMatch = /\s\[([^\]]+)\]$/.exec(rawMessage);
      const ruleId = ruleMatch?.[1] ?? "eslint";
      const message =
        ruleMatch?.index === undefined
          ? rawMessage
          : rawMessage.slice(0, ruleMatch.index).trim();

      if (filePath !== undefined && filePath.length > 0 && message.length > 0) {
        findings.push({
          filePath,
          line: Number.isFinite(line) && line > 0 ? line : 1,
          column: Number.isFinite(column) && column > 0 ? column : 1,
          ruleId:
            severity === "warning"
              ? `eslint:${ruleId}:warning`
              : `eslint:${ruleId}`,
          message,
        });
      }

      continue;
    }

    if (
      rawLine.trim().length > 0 &&
      !/^\s/.test(rawLine) &&
      !rawLine.trim().startsWith("✖")
    ) {
      currentFile = rawLine.trim();
      continue;
    }

    const stylish = /^\s+(\d+):(\d+)\s+(error|warning)\s+(\S.*)$/.exec(rawLine);

    if (stylish === null || currentFile === undefined) {
      continue;
    }

    const line = Number.parseInt(stylish[1] ?? "1", 10);
    const column = Number.parseInt(stylish[2] ?? "1", 10);
    const severity = stylish[3] ?? "error";
    const rest = stylish[4]?.trim() ?? "";
    const parts = rest.split(/\s{2,}/);
    const ruleId = parts.length > 1 ? parts[parts.length - 1] : "eslint";
    const message = parts.length > 1 ? parts.slice(0, -1).join("  ") : rest;

    if (message.length > 0) {
      findings.push({
        filePath: currentFile,
        line: Number.isFinite(line) && line > 0 ? line : 1,
        column: Number.isFinite(column) && column > 0 ? column : 1,
        ruleId:
          severity === "warning"
            ? `eslint:${ruleId}:warning`
            : `eslint:${ruleId}`,
        message,
      });
    }
  }

  return findings;
}

function diagnosticToIssue(
  category: "typecheck" | "lint",
  finding: DiagnosticFinding,
): IssueItem {
  return {
    id: stableIssueId(category, finding.filePath, finding.line, finding.ruleId),
    filePath: finding.filePath,
    line: finding.line,
    category,
    ruleId: finding.ruleId,
    message: finding.message,
    status: "pending",
  };
}

function isQueueNoiseSlopFinding(finding: SlopFinding): boolean {
  const normalized = finding.filePath.replace(/\\/g, "/");
  if (
    normalized.startsWith("benchmarks/") ||
    normalized.startsWith("tests/fixtures/")
  ) {
    return true;
  }
  return (
    finding.ruleId === "placeholder_return" &&
    /(?:^|\/)(?:tests?|__tests__)\//.test(normalized)
  );
}

function groupSlopFindingsByFileAndRule(
  findings: readonly SlopFinding[],
): IssueItem[] {
  const groups = new Map<
    string,
    {
      filePath: string;
      ruleId: string;
      firstLine: number;
      firstSnippet: string;
      count: number;
      fingerprint?: string | undefined;
      symbol?: string | undefined;
    }
  >();

  for (const finding of findings) {
    if (isQueueNoiseSlopFinding(finding)) {
      continue;
    }
    const key = `${finding.filePath}:${finding.ruleId}`;
    const group = groups.get(key);

    if (group === undefined) {
      groups.set(key, {
        filePath: finding.filePath,
        ruleId: finding.ruleId,
        firstLine: finding.line,
        firstSnippet: finding.snippet,
        count: 1,
        fingerprint: finding.fingerprint,
        symbol: finding.symbol,
      });
      continue;
    }

    group.count += 1;
  }

  return Array.from(groups.values()).map((group) => ({
    id: stableIssueId("slop", group.filePath, group.firstLine, group.ruleId),
    filePath: group.filePath,
    line: group.firstLine,
    category: "slop" as const,
    ruleId: group.ruleId,
    message: `${group.ruleId} detected ${group.count} time(s): ${group.firstSnippet}`,
    status: "pending" as const,
    ...(group.fingerprint === undefined
      ? {}
      : { fingerprint: group.fingerprint }),
    ...(group.symbol === undefined ? {} : { symbol: group.symbol }),
  }));
}

function failingTestToIssue(testId: string): IssueItem {
  const filePathMatch = /^([^\s>]+?\.(?:test|spec)\.[A-Za-z0-9]+)(?:\s|$)/.exec(
    testId,
  );
  const firstToken = testId.split(/\s+/)[0];
  const filePath =
    filePathMatch?.[1] ??
    (firstToken !== undefined && firstToken.length > 0
      ? firstToken
      : "unknown-test");

  return {
    id: stableIssueId("test", filePath, 1, "failing_test"),
    filePath,
    line: 1,
    category: "test",
    ruleId: "failing_test",
    message: testId,
    status: "pending",
    symbol: testId,
  };
}

export function sortIssues(issues: readonly IssueItem[]): IssueItem[] {
  return [...issues].sort((left, right) => {
    const priorityDifference =
      CATEGORY_PRIORITY[left.category] - CATEGORY_PRIORITY[right.category];

    if (priorityDifference !== 0) {
      return priorityDifference;
    }

    const pathDifference = left.filePath.localeCompare(right.filePath);

    if (pathDifference !== 0) {
      return pathDifference;
    }

    if (left.line !== right.line) {
      return left.line - right.line;
    }

    return left.ruleId.localeCompare(right.ruleId);
  });
}

interface ScanData {
  typecheckResult: OracleResult;
  lintResult: OracleResult;
  failingTests: string[];
  slopFindings: SlopFinding[];
}

async function collectScanData(options: ScannerOptions): Promise<ScanData> {
  const [typecheckResult, lintResult, testBaseline, slopFindings] =
    await Promise.all([
      runTypecheckOracle(options.repoPath, {
        overrideCommand: options.typecheckCommand,
        timeoutMs: options.timeoutMs,
      }),
      runLintOracle(options.repoPath, {
        overrideCommand: options.lintCommand,
        timeoutMs: options.timeoutMs,
      }),
      snapshotFailingTests(options.repoPath, {
        overrideCommand: options.testCommand,
        timeoutMs: options.timeoutMs,
      }),
      Promise.resolve(collectSlopFindings(options.repoPath)),
    ]);

  return {
    typecheckResult,
    lintResult,
    failingTests: testBaseline.failingTests,
    slopFindings,
  };
}

function buildIssues(repoPath: string, data: ScanData): IssueItem[] {
  const typecheckFindings = parseTypeScriptDiagnostics(
    data.typecheckResult.details ?? "",
  ).map((finding) => ({
    ...finding,
    filePath: normalizeDiagnosticPath(repoPath, finding.filePath),
  }));
  const lintFindings = parseEslintDiagnostics(
    data.lintResult.details ?? "",
  ).map((finding) => ({
    ...finding,
    filePath: normalizeDiagnosticPath(repoPath, finding.filePath),
  }));
  const issues = [
    ...data.failingTests.map(failingTestToIssue),
    ...typecheckFindings.map((finding) =>
      diagnosticToIssue("typecheck", finding),
    ),
    ...lintFindings.map((finding) => diagnosticToIssue("lint", finding)),
    ...groupSlopFindingsByFileAndRule(data.slopFindings),
  ];

  return sortIssues(issues);
}

function buildBaseline(repoPath: string, data: ScanData): BaselineSnapshot {
  return {
    failingTests: data.failingTests,
    slopFingerprints: data.slopFindings.map((finding) => finding.fingerprint),
    typecheckDiagnostics: parseTypeScriptDiagnostics(
      data.typecheckResult.details ?? "",
    ).map((finding) => ({
      ...finding,
      filePath: normalizeDiagnosticPath(repoPath, finding.filePath),
    })),
    lintDiagnostics: parseEslintDiagnostics(data.lintResult.details ?? "").map(
      (finding) => ({
        ...finding,
        filePath: normalizeDiagnosticPath(repoPath, finding.filePath),
      }),
    ),
    capturedAt: new Date().toISOString(),
  };
}

export async function scanRepository(
  options: ScannerOptions,
): Promise<IssueItem[]> {
  const data = await collectScanData(options);
  const sorted = buildIssues(options.repoPath, data);
  const maxIssues = options.maxIssues;

  return maxIssues === undefined ? sorted : sorted.slice(0, maxIssues);
}

export async function captureBaseline(
  options: ScannerOptions,
): Promise<BaselineSnapshot> {
  return buildBaseline(options.repoPath, await collectScanData(options));
}

export async function scanRepositoryWithBaseline(
  options: ScannerOptions,
): Promise<{ issues: IssueItem[]; baseline: BaselineSnapshot }> {
  const data = await collectScanData(options);
  const sorted = buildIssues(options.repoPath, data);
  const issues =
    options.maxIssues === undefined
      ? sorted
      : sorted.slice(0, options.maxIssues);

  return {
    issues,
    baseline: buildBaseline(options.repoPath, data),
  };
}
