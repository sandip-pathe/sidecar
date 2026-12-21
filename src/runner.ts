import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DEFAULT_FIREWORKS_MODEL,
  FireworksProposer,
} from "./proposer/fireworks.js";
import type { Proposer } from "./proposer/fireworks.js";
import {
  runBlastRadiusOracle,
  runLintOracle,
  runSlopDetectorOracle,
  runTestsOracle,
  runTypecheckOracle,
} from "./oracles/index.js";
import {
  abortAttempt,
  commitAll,
  createBranchIsolation,
  getDiffStats,
  resetAttemptToBase,
  switchBranch,
} from "./git.js";
import { applyPatchEdits } from "./patch.js";
import {
  normalizeDiagnosticPath,
  parseEslintDiagnostics,
  parseTypeScriptDiagnostics,
  scanRepositoryWithBaseline,
} from "./scanner.js";
import { writeDualMorningReport } from "./report/index.js";
import {
  FileShiftMemory,
  appendEvent,
  createInitialShiftState,
  loadCheckpoint,
  saveCheckpoint,
} from "./state.js";
import type { ShiftMemory } from "./state.js";
import { redactValue } from "./redact.js";
import { buildCompactContext } from "./context.js";
import type {
  DiagnosticFinding,
  DiffStats,
  GateName,
  IssueItem,
  MemoryLesson,
  OracleResult,
  ShiftState,
  SlopFinding,
} from "./types.js";
import { usageCostUsd } from "./cost.js";

export interface RunnerOptions {
  repoPath: string;
  runsDir?: string | undefined;
  shiftId?: string | undefined;
  maxIssues?: number | undefined;
  dryRun?: boolean | undefined;
  model?: string | undefined;
  proposer?: Proposer | undefined;
  typecheckCommand?: string | undefined;
  lintCommand?: string | undefined;
  testCommand?: string | undefined;
  timeoutMs?: number | undefined;
  untilComplete?: boolean | undefined;
  maxHours?: number | undefined;
  maxCostUsd?: number | undefined;
  fileFilters?: readonly string[] | undefined;
  ruleFilters?: readonly string[] | undefined;
  issueIdFilters?: readonly string[] | undefined;
  onGateResult?:
    | ((issueId: string, result: OracleResult) => void)
    | undefined;
}

export interface RunnerResult {
  state: ShiftState;
  runDir: string;
  processedCount: number;
  markdownPath: string;
  htmlPath: string;
}

const MAX_ATTEMPTS = 2;
const EMPTY_DIFF_STATS: DiffStats = {
  filesChanged: 0,
  linesAdded: 0,
  linesDeleted: 0,
  files: [],
};

function envInteger(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeFilterPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

export function filterIssuesForRun(
  issues: readonly IssueItem[],
  options: Pick<
    RunnerOptions,
    "fileFilters" | "ruleFilters" | "issueIdFilters"
  >,
): IssueItem[] {
  const files = (options.fileFilters ?? [])
    .map(normalizeFilterPath)
    .filter((value) => value.length > 0);
  const rules = (options.ruleFilters ?? [])
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value.length > 0);
  const issueIds = (options.issueIdFilters ?? [])
    .map((value) => value.trim())
    .filter((value) => value.length > 0);

  if (files.length === 0 && rules.length === 0 && issueIds.length === 0) {
    return [...issues];
  }

  return issues.filter((issue) => {
    if (files.length > 0) {
      const filePath = normalizeFilterPath(issue.filePath);
      const matchesFile = files.some(
        (filter) =>
          filePath === filter ||
          filePath.startsWith(`${filter.replace(/\/$/, "")}/`),
      );

      if (!matchesFile) {
        return false;
      }
    }

    if (
      rules.length > 0 &&
      !rules.includes(issue.ruleId.toLowerCase())
    ) {
      return false;
    }

    if (
      issueIds.length > 0 &&
      !issueIds.includes(issue.id)
    ) {
      return false;
    }

    return true;
  });
}


function createShiftId(): string {
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).slice(2, 8);
  return `sidecar-${timestamp}-${random}`;
}

function getRunDir(runsDir: string, shiftId: string): string {
  return join(runsDir, shiftId);
}

function formatOracleFailure(results: readonly OracleResult[]): string {
  return JSON.stringify(
    redactValue(
      results
        .filter((result) => !result.passed)
        .map((result) => ({
          gate: result.gate,
          summary: result.summary,
          details: result.details ?? "",
        })),
    ),
    null,
    2,
  );
}

function unsafePathResult(message: string): OracleResult {
  return {
    gate: "blast_radius",
    passed: false,
    status: "fail",
    durationMs: 0,
    summary: "Unsafe patch path rejected",
    details: message,
  };
}

function targetUnresolvedResult(issue: IssueItem): OracleResult {
  return {
    gate: "slop_detector",
    passed: false,
    status: "fail",
    durationMs: 0,
    summary: "Target slop issue was not removed",
    details: `Issue ${issue.id} still exists after the proposal`,
  };
}

function targetResolved(
  issue: IssueItem,
  slopFindings: readonly SlopFinding[],
): boolean {
  if (issue.category !== "slop" || issue.fingerprint === undefined) {
    return true;
  }

  return !slopFindings.some(
    (finding) => finding.fingerprint === issue.fingerprint,
  );
}

function diagnosticKey(finding: DiagnosticFinding): string {
  return `${finding.filePath}|${finding.ruleId}|${finding.message}`;
}

function applyDiagnosticBaseline(
  gate: "lint" | "typecheck",
  result: OracleResult,
  baseline: readonly DiagnosticFinding[],
  issue: IssueItem,
  repoPath: string,
): OracleResult {
  if (result.passed || result.status !== "fail") {
    return result;
  }

  const parser =
    gate === "lint" ? parseEslintDiagnostics : parseTypeScriptDiagnostics;
  const current = parser(result.details ?? "").map((finding) => ({
    ...finding,
    filePath: normalizeDiagnosticPath(repoPath, finding.filePath),
  }));

  if (current.length === 0) {
    return result;
  }

  const baselineKeys = new Set(baseline.map(diagnosticKey));
  const newDiagnostics = current.filter(
    (finding) => !baselineKeys.has(diagnosticKey(finding)),
  );
  const targetStillPresent = current.some(
    (finding) =>
      issue.category === gate &&
      finding.filePath === issue.filePath &&
      finding.ruleId === issue.ruleId,
  );

  if (newDiagnostics.length === 0 && !targetStillPresent) {
    return {
      ...result,
      passed: true,
      status: "pass",
      summary: `No new ${gate} diagnostics; target resolved`,
    };
  }

  const reasons: string[] = [];

  if (newDiagnostics.length > 0) {
    reasons.push(`${newDiagnostics.length} new diagnostic(s)`);
  }

  if (targetStillPresent) {
    reasons.push("target diagnostic still present");
  }

  return {
    ...result,
    passed: false,
    status: "fail",
    summary: `${gate} failed: ${reasons.join("; ")}`,
  };
}

function updateIssue(
  state: ShiftState,
  issueId: string,
  status: IssueItem["status"],
): ShiftState {
  return {
    ...state,
    issues: state.issues.map((issue) =>
      issue.id === issueId ? { ...issue, status } : issue,
    ),
  };
}

function quarantineReason(results: readonly OracleResult[]): string {
  const failed = results.filter((result) => !result.passed);
  const gates = failed.map((result) => result.gate).join(", ");
  const first = failed[0];

  if (first === undefined) {
    return "Proposal failed for an unknown reason";
  }

  return `Failed gates: ${gates}. ${first.summary}`;
}

async function runOracles(
  options: RunnerOptions,
  repoPath: string,
  issue: IssueItem,
  state: ShiftState,
  diffStats: DiffStats,
): Promise<OracleResult[]> {
  const changedFiles = diffStats.files.map((file) => file.path);
  const results: OracleResult[] = [];

  const blast = await runBlastRadiusOracle(repoPath, {
    maxFilesChanged: envInteger("SIDECAR_MAX_FILES_CHANGED", 2),
    maxLinesChanged: envInteger("SIDECAR_MAX_LINES_CHANGED", 60),
  });
  results.push(blast);

  const lint = applyDiagnosticBaseline(
    "lint",
    await runLintOracle(repoPath, {
      overrideCommand: options.lintCommand,
      timeoutMs: options.timeoutMs,
    }),
    state.baseline.lintDiagnostics,
    issue,
    repoPath,
  );
  results.push(lint);

  const typecheck = applyDiagnosticBaseline(
    "typecheck",
    await runTypecheckOracle(repoPath, {
      overrideCommand: options.typecheckCommand,
      timeoutMs: options.timeoutMs,
    }),
    state.baseline.typecheckDiagnostics,
    issue,
    repoPath,
  );
  results.push(typecheck);

  const tests = await runTestsOracle(repoPath, {
    overrideCommand: options.testCommand,
    timeoutMs: options.timeoutMs,
    baselineFailingTests: state.baseline.failingTests,
    targetTestIds: issue.category === "test" ? [issue.message] : undefined,
  });
  results.push(tests);

  const slop = runSlopDetectorOracle({
    repoPath,
    changedFiles,
    baselineFingerprints: state.baseline.slopFingerprints,
  });
  results.push(slop);

  if (!targetResolved(issue, slop.slopFindings ?? [])) {
    results.push(targetUnresolvedResult(issue));
  }

  for (const result of results) {
    options.onGateResult?.(issue.id, result);
  }

  return results;
}

function recordSlopIncident(
  state: ShiftState,
  issue: IssueItem,
  attempt: number,
  slopResult: OracleResult,
): ShiftState {
  const findings = (slopResult.slopFindings ?? []).filter(
    (finding) => !finding.baseline,
  );

  if (findings.length === 0 || slopResult.passed) {
    return state;
  }

  return {
    ...state,
    slopCaught: [
      ...state.slopCaught,
      {
        issueId: issue.id,
        attempt,
        source: "proposal",
        findings,
        blocked: true,
      },
    ],
    totals: {
      ...state.totals,
      slopBlocked: state.totals.slopBlocked + findings.length,
    },
  };
}

function memoryLessonFromFailure(
  issue: IssueItem,
  results: readonly OracleResult[],
  suffix: string,
): MemoryLesson {
  return {
    id: `${issue.id}-${suffix}`,
    scope: issue.filePath,
    lesson: formatOracleFailure(results),
    hits: 0,
    filePath: issue.filePath,
    ...(issue.symbol === undefined ? {} : { symbol: issue.symbol }),
  };
}

async function processIssue(
  options: RunnerOptions,
  state: ShiftState,
  issue: IssueItem,
  memory: ShiftMemory,
  proposer: Proposer,
  runDir: string,
): Promise<ShiftState> {
  const repoPath = resolve(options.repoPath);
  const initialMemory = memory.recall(issue);
  const snapshot = await createBranchIsolation(repoPath, issue.id);
  let workingState = updateIssue(state, issue.id, "in_progress");
  let priorFailure: string | undefined;
  const allFailedGates = new Set<GateName>();
  let totalLatencyMs = 0;
  let totalCostUsd = 0;
  let proposerModelId: string | undefined;
  let lastDiffStats: DiffStats = EMPTY_DIFF_STATS;

  appendEvent(runDir, {
    type: "issue_started",
    issueId: issue.id,
    data: { branch: snapshot.branch, attempt: 1 },
  });

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const recalledMemory =
      attempt === 1 ? initialMemory : memory.recall(issue);

    if (attempt > 1 && recalledMemory.length > 0) {
      workingState = {
        ...workingState,
        totals: {
          ...workingState.totals,
          memoryHits: workingState.totals.memoryHits + recalledMemory.length,
        },
      };

      for (const lesson of recalledMemory) {
        memory.recordHit(lesson.id);
      }
    }

    const compactContext = await buildCompactContext({
      repoPath,
      changedFiles: [issue.filePath],
      logText: priorFailure,
      baseRef: snapshot.baseCommit,
    });

    const proposerResult = await proposer.propose({
      issue,
      repoPath,
      attempt,
      memoryLessons: recalledMemory,
      priorFailure,
      context: compactContext,
    });

    proposerModelId = proposerResult.modelId;
    totalLatencyMs += proposerResult.latencyMs;
    const attemptCostUsd =
      proposerResult.usage.costUsd ?? usageCostUsd(proposerResult.usage);
    totalCostUsd += attemptCostUsd;
    workingState = {
      ...workingState,
      model: proposerModelId,
      totals: {
        ...workingState.totals,
        tokensIn: workingState.totals.tokensIn + proposerResult.usage.promptTokens,
        tokensOut:
          workingState.totals.tokensOut + proposerResult.usage.completionTokens,
        costUsd: workingState.totals.costUsd + attemptCostUsd,
      },
    };

    let results: OracleResult[];

    try {
      applyPatchEdits(repoPath, proposerResult.proposal.edits);
      const diffStats = await getDiffStats(repoPath, snapshot.baseCommit);
      lastDiffStats = diffStats;
      results = await runOracles(
        options,
        repoPath,
        issue,
        workingState,
        diffStats,
      );

      if (results.every((result) => result.passed)) {
        const commitSha = await commitAll(
          repoPath,
          `sidecar: fix ${issue.id}`,
        );
        await switchBranch(repoPath, snapshot.baseBranch);

        const fixedBranch = {
          issueId: issue.id,
          branch: snapshot.branch,
          commitSha,
          filesChanged: diffStats.filesChanged,
          diffStats,
          costUsd: totalCostUsd,
          latencyMs: totalLatencyMs,
          oracleResults: results,
        };

        workingState = {
          ...updateIssue(workingState, issue.id, "fixed"),
          fixedBranches: [...workingState.fixedBranches, fixedBranch],
          updatedAt: new Date().toISOString(),
        };
        appendEvent(runDir, {
          type: "issue_passed",
          issueId: issue.id,
          data: { branch: snapshot.branch, commitSha },
        });

        return workingState;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results = [unsafePathResult(message)];
      const firstResult = results[0];

      if (firstResult !== undefined) {
        options.onGateResult?.(issue.id, firstResult);
      }
    }

    for (const result of results) {
      if (!result.passed) {
        allFailedGates.add(result.gate);
      }
    }

    workingState = recordSlopIncident(
      workingState,
      issue,
      attempt,
      results.find((result) => result.gate === "slop_detector") ??
        unsafePathResult("slop detector did not run"),
    );

    priorFailure = formatOracleFailure(results);

    if (attempt < MAX_ATTEMPTS) {
      await resetAttemptToBase(snapshot);
      memory.record(
        memoryLessonFromFailure(issue, results, `attempt-${attempt}`),
      );
      appendEvent(runDir, {
        type: "issue_retry",
        issueId: issue.id,
        data: { attempt: attempt + 1, failure: priorFailure },
      });
      continue;
    }

    const rollback = await abortAttempt(snapshot);
    const quarantine = {
      issueId: issue.id,
      filePath: issue.filePath,
      attempts: attempt,
      failedGates: Array.from(allFailedGates),
      reason: quarantineReason(results),
      proposedDiffStats: lastDiffStats,
      rollbackConfirmed: rollback.rollbackConfirmed,
      slopIncidents: workingState.slopCaught.filter(
        (incident) => incident.issueId === issue.id,
      ),
    };

    memory.record(
      memoryLessonFromFailure(issue, results, "final"),
    );

    workingState = {
      ...updateIssue(workingState, issue.id, "quarantined"),
      quarantined: [...workingState.quarantined, quarantine],
      updatedAt: new Date().toISOString(),
    };
    appendEvent(runDir, {
      type: "issue_quarantined",
      issueId: issue.id,
      data: { failedGates: quarantine.failedGates },
    });

    return workingState;
  }

  throw new Error(`Issue ${issue.id} exhausted all attempts without a verdict`);
}

export async function runSidecarShift(
  options: RunnerOptions,
): Promise<RunnerResult> {
  const repoPath = resolve(options.repoPath);
  const runsDir = options.runsDir ?? "runs";
  const shiftId = options.shiftId ?? createShiftId();
  const runDir = getRunDir(runsDir, shiftId);
  mkdirSync(runDir, { recursive: true });

  const { baseline, issues } = await scanRepositoryWithBaseline({
    repoPath,
    typecheckCommand: options.typecheckCommand,
    lintCommand: options.lintCommand,
    testCommand: options.testCommand,
    timeoutMs: options.timeoutMs,
  });
  const model =
    options.model ?? process.env.FIREWORKS_MODEL ?? DEFAULT_FIREWORKS_MODEL;
  let state = createInitialShiftState({
    shiftId,
    repoPath,
    model,
    baseline,
    issues,
  });

  state = saveCheckpoint(runDir, state);
  appendEvent(runDir, {
    type: "shift_started",
    data: { issueCount: issues.length, dryRun: options.dryRun === true },
  });

  if (options.dryRun === true) {
    appendEvent(runDir, { type: "shift_dry_run_complete", data: {} });
    const report = writeDualMorningReport(runDir, state);
    return {
      state,
      runDir,
      processedCount: 0,
      markdownPath: report.markdownPath,
      htmlPath: report.htmlPath,
    };
  }

  const proposer =
    options.proposer ?? new FireworksProposer({ model: options.model });
  const memory = new FileShiftMemory(runDir);
  const maxIssues = options.maxIssues ?? 5;
  const pendingIssues = state.issues.filter(
    (issue) => issue.status === "pending" || issue.status === "in_progress",
  );
  const filteredPendingIssues = filterIssuesForRun(pendingIssues, options);
  const issuesToProcess =
    options.untilComplete === true
      ? filteredPendingIssues
      : filteredPendingIssues.slice(0, maxIssues);
  let processedCount = 0;
  const startedAt = Date.now();

  for (const issue of issuesToProcess) {
    const elapsedHours = (Date.now() - startedAt) / 3_600_000;

    if (
      options.maxHours !== undefined &&
      elapsedHours >= options.maxHours
    ) {
      appendEvent(runDir, {
        type: "shift_stopped",
        data: {
          reason: "max_hours",
          elapsedHours,
          limit: options.maxHours,
        },
      });
      break;
    }

    if (
      options.maxCostUsd !== undefined &&
      state.totals.costUsd >= options.maxCostUsd
    ) {
      appendEvent(runDir, {
        type: "shift_stopped",
        data: {
          reason: "max_cost_usd",
          costUsd: state.totals.costUsd,
          limit: options.maxCostUsd,
        },
      });
      break;
    }

    state = await processIssue(
      options,
      state,
      issue,
      memory,
      proposer,
      runDir,
    );
    state = saveCheckpoint(runDir, state);
    processedCount += 1;
  }

  state = {
    ...state,
    updatedAt: new Date().toISOString(),
  };
  state = saveCheckpoint(runDir, state);
  appendEvent(runDir, {
    type: "shift_completed",
    data: { processedCount },
  });

  const report = writeDualMorningReport(runDir, state);
  return {
    state,
    runDir,
    processedCount,
    markdownPath: report.markdownPath,
    htmlPath: report.htmlPath,
  };
}

export async function resumeSidecarShift(
  options: RunnerOptions & { shiftId: string },
): Promise<RunnerResult> {
  const runsDir = options.runsDir ?? "runs";
  const runDir = getRunDir(runsDir, options.shiftId);
  const loaded = loadCheckpoint(runDir);

  if (loaded === null) {
    throw new Error(`No Sidecar checkpoint found for shift ${options.shiftId}`);
  }

  let state = loaded;
  const proposer =
    options.proposer ?? new FireworksProposer({ model: options.model });
  const memory = new FileShiftMemory(runDir);
  const maxIssues = options.maxIssues ?? 5;
  const pendingIssues = state.issues
    .map((issue) =>
      issue.status === "in_progress"
        ? { ...issue, status: "pending" as const }
        : issue,
    )
    .filter((issue) => issue.status === "pending");
  const filteredPendingIssues = filterIssuesForRun(pendingIssues, options);
  const issuesToProcess =
    options.untilComplete === true
      ? filteredPendingIssues
      : filteredPendingIssues.slice(0, maxIssues);
  let processedCount = 0;
  const startedAt = Date.now();

  appendEvent(runDir, { type: "shift_resumed", data: {} });

  for (const issue of issuesToProcess) {
    const elapsedHours = (Date.now() - startedAt) / 3_600_000;

    if (
      options.maxHours !== undefined &&
      elapsedHours >= options.maxHours
    ) {
      appendEvent(runDir, {
        type: "shift_stopped",
        data: {
          reason: "max_hours",
          elapsedHours,
          limit: options.maxHours,
        },
      });
      break;
    }

    if (
      options.maxCostUsd !== undefined &&
      state.totals.costUsd >= options.maxCostUsd
    ) {
      appendEvent(runDir, {
        type: "shift_stopped",
        data: {
          reason: "max_cost_usd",
          costUsd: state.totals.costUsd,
          limit: options.maxCostUsd,
        },
      });
      break;
    }

    state = await processIssue(
      options,
      state,
      issue,
      memory,
      proposer,
      runDir,
    );
    state = saveCheckpoint(runDir, state);
    processedCount += 1;
  }

  state = {
    ...state,
    updatedAt: new Date().toISOString(),
  };
  state = saveCheckpoint(runDir, state);
  appendEvent(runDir, {
    type: "shift_completed",
    data: { processedCount },
  });

  const report = writeDualMorningReport(runDir, state);
  return {
    state,
    runDir,
    processedCount,
    markdownPath: report.markdownPath,
    htmlPath: report.htmlPath,
  };
}
