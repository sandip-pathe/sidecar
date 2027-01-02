import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { FireworksProposer } from "./proposer/fireworks.js";
import { resolveModelForTask } from "./proposer/router.js";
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
  scanRepositoryWithBaseline,
} from "./scanner.js";
import { writeDualMorningReport } from "./report/index.js";
import {
  openOrUpdatePullRequest,
  pullRequestUrl,
  type CommandRunner,
} from "./github/pr.js";
import {
  FileShiftMemory,
  acquireShiftLock,
  appendEvent,
  createInitialShiftState,
  loadCheckpoint,
  saveCheckpoint,
} from "./state.js";
import {
  buildSettlement,
  evaluateBudgetStop,
  isProviderQuotaError,
  orderIssuesByBudget,
  remainingBudgetFraction,
  type BudgetStopReason,
} from "./budget.js";
import type { ShiftMemory } from "./state.js";
import { buildCompactContext } from "./context.js";
import { filterIssuesForRun } from "./issueFilter.js";
import { listRunCheckpoints } from "./omega/checkpoint.js";
import { RunLogger } from "./omega/logger.js";
import type { SidecarOmegaMemory } from "./omega/memory.js";
import {
  resumeOmegaCrewShift,
  runOmegaCrewShift,
} from "./omega/orchestrator.js";
import type {
  MechanicHandler,
  OmegaCrewRunOptions,
} from "./omega/orchestrator.js";
import type { ScoutResult } from "./omega/scout.js";
import type { SonarQubeCloudClient } from "./sonar.js";
import {
  EMPTY_DIFF_STATS,
  applyDiagnosticBaseline,
  formatOracleFailure,
  quarantineReason,
  targetResolved,
  targetUnresolvedResult,
} from "./oracleEvaluation.js";
import type {
  DiffStats,
  FixedBranch,
  GateName,
  IssueItem,
  MemoryLesson,
  OracleResult,
  RunCheckpoint,
  ShiftState,
  StepName,
  WorkerMode,
} from "./types.js";
import { usageCostUsd } from "./cost.js";

export { filterIssuesForRun } from "./issueFilter.js";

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
  reserveUsd?: number | undefined;
  fileFilters?: readonly string[] | undefined;
  ruleFilters?: readonly string[] | undefined;
  issueIdFilters?: readonly string[] | undefined;
  onGateResult?:
    | ((issueId: string, result: OracleResult) => void)
    | undefined;
  resume?: boolean | undefined;
  runId?: string | undefined;
  worker?: WorkerMode | undefined;
  tirionBin?: string | undefined;
  tirionTimeoutMs?: number | undefined;
  sonarClient?: SonarQubeCloudClient | undefined;
  omegaMemory?: SidecarOmegaMemory | undefined;
  logger?: RunLogger | undefined;
  now?: (() => Date) | undefined;
  signal?: AbortSignal | undefined;
  onStepTransition?:
    | ((checkpoint: RunCheckpoint, step: StepName) => Promise<void> | void)
    | undefined;
  scoutHandler?: (() => Promise<ScoutResult> | ScoutResult) | undefined;
  mechanicHandler?: MechanicHandler | undefined;
  oracleRunner?: (() => Promise<OracleResult[]>) | undefined;
  openPr?: boolean | undefined;
  prBaseBranch?: string | undefined;
  commandRunner?: CommandRunner | undefined;
}

export interface RunnerResult {
  state: ShiftState;
  runDir: string;
  processedCount: number;
  markdownPath: string;
  htmlPath: string;
}

const MAX_ATTEMPTS = 2;

function envInteger(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function createShiftId(): string {
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).slice(2, 8);
  return `sidecar-${timestamp}-${random}`;
}

function getRunDir(runsDir: string, shiftId: string): string {
  return join(runsDir, shiftId);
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

        let fixedBranch: FixedBranch = {
          issueId: issue.id,
          branch: snapshot.branch,
          commitSha,
          filesChanged: diffStats.filesChanged,
          diffStats,
          costUsd: totalCostUsd,
          latencyMs: totalLatencyMs,
          oracleResults: results,
        };

        if (options.openPr === true) {
          const handoff = await openOrUpdatePullRequest(fixedBranch, {
            repoPath,
            baseBranch: options.prBaseBranch,
            runner: options.commandRunner,
          });
          const prUrl = pullRequestUrl(handoff);

          if (prUrl !== undefined) {
            fixedBranch = { ...fixedBranch, prUrl };
          }

          appendEvent(runDir, {
            type: "pr_handoff",
            issueId: issue.id,
            data: {
              status: handoff.status,
              url: handoff.url ?? null,
              reason: handoff.reason ?? null,
            },
          });
        }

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

async function runProposerFallbackShift(
  options: RunnerOptions,
): Promise<RunnerResult> {
  const shiftId = options.shiftId ?? createShiftId();
  const runDir = getRunDir(options.runsDir ?? "runs", shiftId);
  const lock = acquireShiftLock(runDir);

  try {
    return await runProposerFallbackShiftUnlocked({ ...options, shiftId });
  } finally {
    lock.release();
  }
}

async function runProposerFallbackShiftUnlocked(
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
    options.model ?? resolveModelForTask("patch_generation").modelId;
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
  const pendingIssues = state.issues.filter(
    (issue) => issue.status === "pending" || issue.status === "in_progress",
  );
  return processPendingIssues(
    options,
    state,
    pendingIssues,
    proposer,
    memory,
    runDir,
  );
}

async function processPendingIssues(
  options: RunnerOptions,
  initialState: ShiftState,
  pendingIssues: IssueItem[],
  proposer: Proposer,
  memory: FileShiftMemory,
  runDir: string,
): Promise<RunnerResult> {
  let state = initialState;
  const maxIssues = options.maxIssues ?? 5;
  const limits = {
    maxHours: options.maxHours,
    maxCostUsd: options.maxCostUsd,
    reserveUsd: options.reserveUsd,
    workerMode: "api" as const,
  };
  const filteredPendingIssues = filterIssuesForRun(pendingIssues, options);
  const orderedPendingIssues = orderIssuesByBudget(
    filteredPendingIssues,
    remainingBudgetFraction({
      elapsedHours: 0,
      costUsd: state.totals.costUsd,
      limits,
    }),
  );
  const issuesToProcess =
    options.untilComplete === true
      ? orderedPendingIssues
      : orderedPendingIssues.slice(0, maxIssues);
  let processedCount = 0;
  let stopReason: BudgetStopReason =
    issuesToProcess.length === 0 ? "queue_empty" : "completed";
  const startedAt = Date.now();

  for (const issue of issuesToProcess) {
    const elapsedHours = (Date.now() - startedAt) / 3_600_000;
    const budgetStop = evaluateBudgetStop({
      elapsedHours,
      costUsd: state.totals.costUsd,
      limits,
    });

    if (budgetStop !== undefined) {
      stopReason = budgetStop;
      appendEvent(runDir, {
        type: "shift_stopped",
        data: {
          reason: budgetStop,
          elapsedHours,
          costUsd: state.totals.costUsd,
          limit: options.maxCostUsd ?? null,
        },
      });
      break;
    }

    try {
      state = await processIssue(
        options,
        state,
        issue,
        memory,
        proposer,
        runDir,
      );
    } catch (error) {
      if (isProviderQuotaError(error)) {
        stopReason = "provider_quota";
        state = updateIssue(state, issue.id, "pending");
        appendEvent(runDir, {
          type: "shift_stopped",
          data: {
            reason: "provider_quota",
            message: error instanceof Error ? error.message : String(error),
          },
        });
        break;
      }
      throw error;
    }
    state = saveCheckpoint(runDir, state);
    processedCount += 1;
  }

  state = {
    ...state,
    updatedAt: new Date().toISOString(),
    settlement: buildSettlement({
      state,
      stopReason,
      limits,
      elapsedHours: (Date.now() - startedAt) / 3_600_000,
    }),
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

async function resumeProposerFallbackShift(
  options: RunnerOptions & { shiftId: string },
): Promise<RunnerResult> {
  const runDir = getRunDir(options.runsDir ?? "runs", options.shiftId);
  const lock = acquireShiftLock(runDir);

  try {
    return await resumeProposerFallbackShiftUnlocked(options);
  } finally {
    lock.release();
  }
}

async function resumeProposerFallbackShiftUnlocked(
  options: RunnerOptions & { shiftId: string },
): Promise<RunnerResult> {
  const runsDir = options.runsDir ?? "runs";
  const runDir = getRunDir(runsDir, options.shiftId);
  const loaded = loadCheckpoint(runDir);

  if (loaded === null) {
    throw new Error(`No Sidecar checkpoint found for shift ${options.shiftId}`);
  }

  const state = loaded;
  const proposer =
    options.proposer ?? new FireworksProposer({ model: options.model });
  const memory = new FileShiftMemory(runDir);
  const pendingIssues = state.issues
    .map((issue) =>
      issue.status === "in_progress"
        ? { ...issue, status: "pending" as const }
        : issue,
    )
    .filter((issue) => issue.status === "pending");
  appendEvent(runDir, { type: "shift_resumed", data: {} });
  return processPendingIssues(
    options,
    state,
    pendingIssues,
    proposer,
    memory,
    runDir,
  );
}

function toOmegaCrewOptions(options: RunnerOptions): OmegaCrewRunOptions {
  return {
    repoPath: options.repoPath,
    runsDir: options.runsDir,
    shiftId: options.shiftId,
    runId: options.runId,
    maxIssues: options.maxIssues,
    dryRun: options.dryRun,
    untilComplete: options.untilComplete,
    maxHours: options.maxHours,
    maxCostUsd: options.maxCostUsd,
    reserveUsd: options.reserveUsd,
    fileFilters: options.fileFilters,
    ruleFilters: options.ruleFilters,
    issueIdFilters: options.issueIdFilters,
    typecheckCommand: options.typecheckCommand,
    lintCommand: options.lintCommand,
    testCommand: options.testCommand,
    timeoutMs: options.timeoutMs,
    model: options.model,
    worker: options.worker,
    tirionBin: options.tirionBin,
    tirionTimeoutMs: options.tirionTimeoutMs,
    proposer: options.proposer,
    sonarClient: options.sonarClient,
    memory: options.omegaMemory,
    logger: options.logger,
    resume: options.resume,
    now: options.now,
    signal: options.signal,
    onGateResult: options.onGateResult,
    onStepTransition: options.onStepTransition,
    scoutHandler: options.scoutHandler,
    mechanicHandler: options.mechanicHandler,
    oracleRunner: options.oracleRunner,
  };
}

export async function runSidecarShift(
  options: RunnerOptions,
): Promise<RunnerResult> {
  // Programmatic proposer injection is the CI/unit-test API fallback.
  // Production CLI runs use the three-agent Omega crew below.
  if (options.proposer !== undefined) {
    return runProposerFallbackShift(options);
  }

  return runOmegaCrewShift(toOmegaCrewOptions(options));
}

export async function resumeSidecarShift(
  options: RunnerOptions & { shiftId?: string | undefined },
): Promise<RunnerResult> {
  if (options.proposer !== undefined) {
    if (options.shiftId === undefined) {
      throw new Error("--shift is required when resuming with a proposer");
    }
    return resumeProposerFallbackShift({
      ...options,
      shiftId: options.shiftId,
    });
  }

  const repoPath = resolve(options.repoPath);
  const requested = options.shiftId ?? options.runId;
  const checkpoints = listRunCheckpoints(repoPath);
  const matchesNewCheckpoint =
    requested === undefined
      ? checkpoints.some((checkpoint) => checkpoint.status !== "completed")
      : checkpoints.some(
          (checkpoint) =>
            checkpoint.shiftId === requested || checkpoint.runId === requested,
        );

  if (matchesNewCheckpoint) {
    return resumeOmegaCrewShift(
      toOmegaCrewOptions({ ...options, repoPath }),
    );
  }

  if (options.shiftId !== undefined) {
    const legacyRunDir = getRunDir(
      options.runsDir ?? "runs",
      options.shiftId,
    );
    if (loadCheckpoint(legacyRunDir) !== null) {
      return resumeProposerFallbackShift({
        ...options,
        shiftId: options.shiftId,
      });
    }
  }

  return resumeOmegaCrewShift(
    toOmegaCrewOptions({ ...options, repoPath }),
  );
}
