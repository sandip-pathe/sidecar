import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildCompactContext } from "../context.js";
import { usageCostUsd } from "../cost.js";
import {
  abortAttempt,
  branchExists,
  commitAll,
  createBranchIsolation,
  getAttemptBranchName,
  getCurrentBranch,
  getDiffStats,
  resetAttemptToBase,
  switchBranch,
} from "../git.js";
import type { GitAttemptSnapshot } from "../git.js";
import {
  openOrUpdatePullRequest,
  pullRequestUrl,
  type CommandRunner,
} from "../github/pr.js";
import { filterIssuesForRun } from "../issueFilter.js";
import { EMPTY_DIFF_STATS, quarantineReason } from "../oracleEvaluation.js";
import { applyPatchEdits } from "../patch.js";
import type {
  Proposer,
  ProposerResult,
} from "../proposer/fireworks.js";
import { FireworksProposer } from "../proposer/fireworks.js";
import { redactSecrets } from "../redact.js";
import {
  deliverMorningReportWebhook,
  writeDualMorningReport,
} from "../report/index.js";
import { deriveNeedsYouItems } from "../report/model.js";
import {
  acquireShiftLock,
  createInitialShiftState,
  loadCheckpoint as loadLegacyShiftState,
  saveCheckpoint as saveLegacyShiftState,
} from "../state.js";
import {
  buildSettlement,
  evaluateBudgetStop,
  isProviderQuotaError,
  orderIssuesByBudget,
  remainingBudgetFraction,
  type BudgetStopReason,
} from "../budget.js";
import { resolveModelForTask } from "../proposer/router.js";
import {
  notConfiguredQualityGate,
  SonarQubeCloudClient,
} from "../sonar.js";
import {
  buildTirionPrompt,
  runTirionWorker,
} from "../tirion.js";
import type {
  BaselineSnapshot,
  BranchSnapshot,
  DiffStats,
  FixedBranch,
  GateName,
  IssueItem,
  MemoryLesson,
  OracleResult,
  QuarantineEntry,
  RunCheckpoint,
  RunLogPaths,
  ShiftState,
  SlopIncident,
  SonarQualityGate,
  StepName,
  TirionRunResult,
  WorkerMode,
} from "../types.js";
import {
  CheckpointStore,
  createRunCheckpoint,
  ensureGitExcluded,
  findLatestIncompleteCheckpoint,
  getIssueProgress,
  hasCompletedStep,
  listRunCheckpoints,
  SIDECAR_GIT_EXCLUDES,
  upsertIssueProgress,
} from "./checkpoint.js";
import { createSidecarOmegaCrew } from "./crew.js";
import {
  evaluateGatekeeper,
  runGatekeeperOracles,
  runSonarGate,
} from "./gatekeeper.js";
import type { GatekeeperOracleOptions } from "./gatekeeper.js";
import { RunLogger } from "./logger.js";
import {
  SIDECAR_MEMORY_DIR,
  SIDECAR_MEMORY_FILE,
  SidecarOmegaMemory,
} from "./memory.js";
import { runScout } from "./scout.js";
import { readShiftConfig } from "../shiftConfig.js";
import type { ScoutResult } from "./scout.js";

export interface MechanicHandlerContext {
  runId: string;
  repoPath: string;
  issue: IssueItem;
  prompt: string;
  branch: string;
}

export type MechanicHandler = (
  context: MechanicHandlerContext,
) => Promise<TirionRunResult> | TirionRunResult;

export interface OmegaCrewRunOptions {
  repoPath: string;
  runsDir?: string | undefined;
  shiftId?: string | undefined;
  runId?: string | undefined;
  maxIssues?: number | undefined;
  dryRun?: boolean | undefined;
  untilComplete?: boolean | undefined;
  maxHours?: number | undefined;
  maxCostUsd?: number | undefined;
  reserveUsd?: number | undefined;
  fileFilters?: readonly string[] | undefined;
  ruleFilters?: readonly string[] | undefined;
  issueIdFilters?: readonly string[] | undefined;
  typecheckCommand?: string | undefined;
  lintCommand?: string | undefined;
  testCommand?: string | undefined;
  timeoutMs?: number | undefined;
  model?: string | undefined;
  worker?: WorkerMode | undefined;
  tirionBin?: string | undefined;
  tirionTimeoutMs?: number | undefined;
  proposer?: Proposer | undefined;
  sonarClient?: SonarQubeCloudClient | undefined;
  memory?: SidecarOmegaMemory | undefined;
  logger?: RunLogger | undefined;
  resume?: boolean | undefined;
  now?: (() => Date) | undefined;
  signal?: AbortSignal | undefined;
  onGateResult?:
    | ((issueId: string, result: OracleResult) => void)
    | undefined;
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

export interface OmegaCrewRunResult {
  state: ShiftState;
  runDir: string;
  processedCount: number;
  markdownPath: string;
  htmlPath: string;
  checkpointPath: string;
  logPaths: RunLogPaths;
}

function createRunId(): string {
  const timestamp = Date.now().toString(36);
  const random = randomUUID().slice(0, 8);
  return `sidecar-${timestamp}-${random}`;
}

function sanitizeRunId(value: string): string {
  const sanitized = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return sanitized.length > 0 ? sanitized : createRunId();
}

function nowIso(options: OmegaCrewRunOptions): string {
  return options.now?.().toISOString() ?? new Date().toISOString();
}

function nowMs(options: OmegaCrewRunOptions): number {
  return options.now?.().getTime() ?? Date.now();
}

function snapshotFromBranch(
  repoPath: string,
  issueId: string,
  branch: BranchSnapshot,
): GitAttemptSnapshot {
  return {
    repoPath,
    issueId,
    branch: branch.branch,
    baseBranch: branch.baseBranch,
    baseCommit: branch.baseCommit,
    untrackedBefore: branch.untrackedBefore,
  };
}

function branchSnapshotFromAttempt(
  attempt: GitAttemptSnapshot,
): BranchSnapshot {
  return {
    branch: attempt.branch,
    baseBranch: attempt.baseBranch,
    baseCommit: attempt.baseCommit,
    untrackedBefore: attempt.untrackedBefore,
  };
}

function isIssueFinished(checkpoint: RunCheckpoint, issueId: string): boolean {
  return (
    checkpoint.completedIssueIds.includes(issueId) ||
    checkpoint.quarantinedIssueIds.includes(issueId) ||
    checkpoint.issueProgress[issueId]?.status === "reported"
  );
}

function updateIssueStatus(
  state: ShiftState,
  issueId: string,
  status: IssueItem["status"],
  now: string,
): ShiftState {
  return {
    ...state,
    updatedAt: now,
    issues: state.issues.map((issue) =>
      issue.id === issueId ? { ...issue, status } : issue,
    ),
  };
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values));
}

function stateFromCheckpoint(
  checkpoint: RunCheckpoint,
  repoPath: string,
  workerMode: WorkerMode,
  baseline: BaselineSnapshot,
  model?: string | undefined,
): ShiftState {
  const state = createInitialShiftState({
    shiftId: checkpoint.shiftId,
    repoPath,
    model:
      workerMode === "tirion"
        ? "tirion"
        : model ?? resolveModelForTask("patch_generation").modelId,
    issues: checkpoint.queue,
    baseline,
    now: checkpoint.startedAt,
  });

  return {
    ...state,
    workerMode,
    cyclesRun: 1,
    ...(checkpoint.sonar === undefined ? {} : { sonar: checkpoint.sonar }),
    crashRecovery: checkpoint.crashRecovery,
    ...(checkpoint.logPaths === undefined
      ? {}
      : { logPaths: checkpoint.logPaths }),
  };
}

function loadOrCreateState(
  runDir: string,
  checkpoint: RunCheckpoint,
  repoPath: string,
  workerMode: WorkerMode,
  model?: string | undefined,
): ShiftState {
  const loaded = loadLegacyShiftState(runDir);

  if (loaded !== null) {
    return loaded;
  }

  return stateFromCheckpoint(
    checkpoint,
    repoPath,
    workerMode,
    {
      failingTests: [],
      slopFingerprints: [],
      typecheckDiagnostics: [],
      lintDiagnostics: [],
      capturedAt: checkpoint.startedAt,
    },
    model,
  );
}

function selectIssuesToProcess(
  checkpoint: RunCheckpoint,
  options: OmegaCrewRunOptions,
): IssueItem[] {
  const pending = checkpoint.queue.filter(
    (issue) => !isIssueFinished(checkpoint, issue.id),
  );
  const currentIndex =
    checkpoint.currentIssueId === undefined
      ? -1
      : pending.findIndex((issue) => issue.id === checkpoint.currentIssueId);
  const ordered =
    currentIndex > 0
      ? [
          ...pending.slice(currentIndex, currentIndex + 1),
          ...pending.slice(0, currentIndex),
          ...pending.slice(currentIndex + 1),
        ]
      : pending;
  const maxIssues = options.maxIssues ?? 5;

  return options.untilComplete === true
    ? ordered
    : ordered.slice(0, maxIssues);
}

async function safeAbortAttempt(
  snapshot: GitAttemptSnapshot,
): Promise<{ rollbackConfirmed: boolean; error?: string }> {
  try {
    if (await branchExists(snapshot.repoPath, snapshot.branch)) {
      return await abortAttempt(snapshot);
    }

    const current = await getCurrentBranch(snapshot.repoPath);
    if (current !== snapshot.baseBranch) {
      await switchBranch(snapshot.repoPath, snapshot.baseBranch);
    }
    return { rollbackConfirmed: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      rollbackConfirmed: false,
      error: redactSecrets(message),
    };
  }
}

function tirionErrorResult(
  error: unknown,
  workerMode: WorkerMode,
  command: string,
  prompt: string,
): TirionRunResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    workerMode,
    status: "error",
    command,
    exitCode: null,
    durationMs: 0,
    timedOut: false,
    stdout: "",
    stderr: redactSecrets(message),
    promptPreview: redactSecrets(prompt).slice(0, 500),
    error: redactSecrets(message),
  };
}

function recordSlopIncidentForIssue(
  state: ShiftState,
  issue: IssueItem,
  oracleResults: readonly OracleResult[],
  now: string,
): ShiftState {
  const slopResult = oracleResults.find(
    (result) => result.gate === "slop_detector",
  );
  const findings = (slopResult?.slopFindings ?? []).filter(
    (finding) => !finding.baseline,
  );

  if (
    findings.length === 0 ||
    state.slopCaught.some((incident) => incident.issueId === issue.id)
  ) {
    return state;
  }

  const incident: SlopIncident = {
    issueId: issue.id,
    attempt: 1,
    source: "proposal",
    findings,
    blocked: true,
  };

  return {
    ...state,
    updatedAt: now,
    slopCaught: [...state.slopCaught, incident],
    totals: {
      ...state.totals,
      slopBlocked: state.totals.slopBlocked + findings.length,
    },
  };
}

function buildQuarantineEntry(input: {
  issue: IssueItem;
  failedGates: GateName[];
  reason: string;
  diffStats: DiffStats;
  rollbackConfirmed: boolean;
  slopIncidents?: readonly SlopIncident[] | undefined;
}): QuarantineEntry {
  const gates: GateName[] =
    input.failedGates.length > 0 ? input.failedGates : ["tirion"];

  return {
    issueId: input.issue.id,
    filePath: input.issue.filePath,
    attempts: 1,
    failedGates: gates,
    reason: input.reason,
    proposedDiffStats: input.diffStats,
    rollbackConfirmed: input.rollbackConfirmed,
    ...(input.slopIncidents === undefined || input.slopIncidents.length === 0
      ? {}
      : { slopIncidents: [...input.slopIncidents] }),
  };
}

function gatekeeperFailureReason(
  oracleResults: readonly OracleResult[],
  failedGates: readonly GateName[],
  sonar: SonarQualityGate,
): string {
  const parts: string[] = [];
  const localFailed = failedGates.some((gate) => gate !== "sonarqube");

  if (localFailed) {
    parts.push(quarantineReason(oracleResults));
  }

  if (sonar.configured && !sonar.passed) {
    const failedConditions = sonar.conditions
      .filter((condition) => condition.status.toUpperCase() !== "OK")
      .map(
        (condition) =>
          `${condition.metricKey}=${condition.actualValue} (${condition.comparator} ${condition.errorThreshold})`,
      )
      .join(", ");
    parts.push(
      `SonarQube Cloud Quality Gate failed (${sonar.status}${failedConditions.length > 0 ? `: ${failedConditions}` : ""})`,
    );
  }

  return parts.length > 0
    ? parts.join("; ")
    : "Proposal failed for an unknown reason";
}

function addFixedBranch(
  state: ShiftState,
  fixed: FixedBranch,
): ShiftState {
  if (state.fixedBranches.some((entry) => entry.issueId === fixed.issueId)) {
    return state;
  }

  return {
    ...state,
    fixedBranches: [...state.fixedBranches, fixed],
  };
}

function addQuarantine(
  state: ShiftState,
  entry: QuarantineEntry,
): ShiftState {
  if (state.quarantined.some((candidate) => candidate.issueId === entry.issueId)) {
    return state;
  }

  return {
    ...state,
    quarantined: [...state.quarantined, entry],
  };
}

function reconcileStateFromCheckpoint(
  state: ShiftState,
  checkpoint: RunCheckpoint,
): ShiftState {
  let next = state;
  const now = checkpoint.updatedAt;

  for (const progress of Object.values(checkpoint.issueProgress)) {
    const issue = checkpoint.queue.find(
      (candidate) => candidate.id === progress.issueId,
    );

    if (issue === undefined) {
      continue;
    }

    if (progress.commitSha !== undefined && progress.branch !== undefined) {
      next = updateIssueStatus(next, issue.id, "fixed", now);
      next = addFixedBranch(next, {
        issueId: issue.id,
        branch: progress.branch.branch,
        commitSha: progress.commitSha,
        filesChanged: (progress.diffStats ?? EMPTY_DIFF_STATS).filesChanged,
        diffStats: progress.diffStats ?? EMPTY_DIFF_STATS,
        costUsd: 0,
        latencyMs: progress.tirion?.durationMs ?? 0,
        oracleResults: progress.oracleResults ?? [],
        ...(progress.prUrl === undefined ? {} : { prUrl: progress.prUrl }),
      });
    }

    if (progress.quarantine !== undefined) {
      next = updateIssueStatus(next, issue.id, "quarantined", now);
      next = addQuarantine(next, progress.quarantine);
    }
  }

  return next;
}

function buildNeedsYou(state: ShiftState): string[] {
  const carriedReview = (state.needsYou ?? []).filter(
    (item) =>
      item.startsWith("Ready for your review/merge:") ||
      item.startsWith("PR-ready:"),
  );
  return uniqueStrings([...carriedReview, ...deriveNeedsYouItems(state)]);
}

function collectTirionExecutions(
  checkpoint: RunCheckpoint,
): TirionRunResult[] {
  return Object.values(checkpoint.issueProgress)
    .map((progress) => progress.tirion)
    .filter((result): result is TirionRunResult => result !== undefined);
}

function collectFlakyTests(checkpoint: RunCheckpoint): string[] {
  return uniqueStrings(
    Object.values(checkpoint.issueProgress).flatMap(
      (progress) => progress.flakyTests ?? [],
    ),
  );
}

async function finalizeSonar(
  state: ShiftState,
  checkpoint: RunCheckpoint,
  sonarClient: SonarQubeCloudClient,
  logger: RunLogger,
  options: OmegaCrewRunOptions,
): Promise<SonarQualityGate> {
  const base =
    checkpoint.sonar ??
    state.sonar ??
    (sonarClient.isConfigured()
      ? await runSonarGate(sonarClient, nowIso(options))
      : notConfiguredQualityGate(nowIso(options), sonarClient.config.projectKey));

  if (!sonarClient.isConfigured()) {
    return base;
  }

  try {
    const finalIssues = await sonarClient.fetchIssues();
    const initialOpenIssues =
      base.initialOpenIssues ?? checkpoint.sonar?.initialOpenIssues;
    const issueDelta =
      initialOpenIssues === undefined
        ? undefined
        : finalIssues.total - initialOpenIssues;

    return {
      ...base,
      finalOpenIssues: finalIssues.total,
      ...(issueDelta === undefined ? {} : { issueDelta }),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`SonarQube final issue count unavailable: ${message}`);
    return base;
  }
}

async function finalizeRun(input: {
  state: ShiftState;
  checkpoint: RunCheckpoint;
  checkpointStore: CheckpointStore;
  runDir: string;
  logger: RunLogger;
  sonarClient: SonarQubeCloudClient;
  options: OmegaCrewRunOptions;
  processedCount: number;
  stopReason?: BudgetStopReason | undefined;
}): Promise<OmegaCrewRunResult> {
  const {
    checkpointStore,
    runDir,
    logger,
    sonarClient,
    options,
  } = input;
  let state = input.state;
  let checkpoint = input.checkpoint;
  const now = nowIso(options);
  const sonar = await finalizeSonar(
    state,
    checkpoint,
    sonarClient,
    logger,
    options,
  );
  state = {
    ...state,
    updatedAt: now,
    workerMode: checkpoint.workerMode,
    cyclesRun: state.cyclesRun ?? 1,
    sonar,
    crashRecovery: checkpoint.crashRecovery,
    flakyTests: collectFlakyTests(checkpoint),
    tirionExecutions: collectTirionExecutions(checkpoint),
    logPaths: logger.paths,
  };
  state = reconcileStateFromCheckpoint(state, checkpoint);
  const settlementLimits = {
    maxHours: options.maxHours,
    maxCostUsd: options.maxCostUsd,
    reserveUsd: options.reserveUsd,
    workerMode: checkpoint.workerMode,
  };
  state = {
    ...state,
    needsYou: buildNeedsYou(state),
    settlement: buildSettlement({
      state,
      stopReason: input.stopReason ?? "completed",
      limits: settlementLimits,
      elapsedHours:
        (nowMs(options) - Date.parse(checkpoint.startedAt)) / 3_600_000,
    }),
  };
  state = saveLegacyShiftState(runDir, state);
  checkpoint = await checkpointStore.recordSonar(checkpoint, sonar);
  const shouldComplete = checkpoint.status !== "stopped";
  checkpoint = await checkpointStore.save({
    ...checkpoint,
    ...(shouldComplete
      ? { status: "completed" as const, currentStep: "reported" as const }
      : {}),
    updatedAt: now,
  });
  await checkpointStore.memory.recordSummary({
    runId: checkpoint.runId,
    fixedCount: state.fixedBranches.length,
    quarantinedCount: state.quarantined.length,
    sonar,
    tirionExecutions: state.tirionExecutions ?? [],
  });
  const report = writeDualMorningReport(runDir, state);
  const webhook = await deliverMorningReportWebhook({
    url: process.env.WEBHOOK_URL,
    state,
  });

  if (webhook.delivered) {
    logger.info(`WEBHOOK delivered status=${webhook.status ?? "unknown"}`);
  } else if (webhook.error !== undefined) {
    logger.warn(`WEBHOOK delivery failed: ${webhook.error}`);
  }

  logger.shiftSummary({
    shiftId: state.shiftId,
    cycles: state.cyclesRun ?? 1,
    fixed: state.fixedBranches.length,
    quarantined: state.quarantined.length,
    sonarStatus: sonar.configured ? sonar.status : undefined,
    issueDelta: sonar.configured ? sonar.issueDelta ?? null : undefined,
    reportMarkdown: report.markdownPath,
    reportHtml: report.htmlPath,
  });

  return {
    state,
    runDir,
    processedCount: input.processedCount,
    markdownPath: report.markdownPath,
    htmlPath: report.htmlPath,
    checkpointPath: checkpointStore.checkpointPath,
    logPaths: logger.paths,
  };
}

async function ensureBranchReady(input: {
  repoPath: string;
  issue: IssueItem;
  checkpoint: RunCheckpoint;
  checkpointStore: CheckpointStore;
  options: OmegaCrewRunOptions;
  mechanicCompleted: boolean;
}): Promise<{
  checkpoint: RunCheckpoint;
  snapshot: GitAttemptSnapshot;
}> {
  const { repoPath, issue, checkpointStore, options, mechanicCompleted } = input;
  let checkpoint = input.checkpoint;
  const progress = getIssueProgress(checkpoint, issue.id);

  if (progress?.branch !== undefined) {
    const snapshot = snapshotFromBranch(repoPath, issue.id, progress.branch);

    if (await branchExists(repoPath, snapshot.branch)) {
      const current = await getCurrentBranch(repoPath);
      if (current !== snapshot.branch) {
        await switchBranch(repoPath, snapshot.branch);
      }
      if (!mechanicCompleted) {
        await resetAttemptToBase(snapshot);
      }
      return { checkpoint, snapshot };
    }
  }

  checkpoint = await checkpointStore.recordStep(checkpoint, {
    step: "branch_ready",
    status: "running",
    issueId: issue.id,
    currentIssueId: issue.id,
    now: nowIso(options),
  });
  const snapshot = await createBranchIsolation(repoPath, issue.id);
  checkpoint = upsertIssueProgress(
    checkpoint,
    issue.id,
    {
      status: "branch_ready",
      branch: branchSnapshotFromAttempt(snapshot),
    },
    nowIso(options),
  );
  checkpoint = await checkpointStore.recordStep(checkpoint, {
    step: "branch_ready",
    status: "completed",
    issueId: issue.id,
    nextStep: "mechanic_fixing",
    evidence: snapshot.branch,
    now: nowIso(options),
  });
  await options.onStepTransition?.(checkpoint, "mechanic_fixing");
  return { checkpoint, snapshot };
}

async function runApiMechanicFallback(input: {
  options: OmegaCrewRunOptions;
  issue: IssueItem;
  prompt: string;
  repoPath: string;
  snapshot: GitAttemptSnapshot;
  memoryLessons: readonly MemoryLesson[];
  onUsage: (result: ProposerResult) => void;
}): Promise<{ stdout: string; stderr: string; exitCode: number; durationMs: number }> {
  const proposer =
    input.options.proposer ??
    new FireworksProposer({ model: input.options.model });
  const context = await buildCompactContext({
    repoPath: input.repoPath,
    changedFiles: [input.issue.filePath],
    baseRef: input.snapshot.baseCommit,
  });
  const proposerResult = await proposer.propose({
    issue: input.issue,
    repoPath: input.repoPath,
    attempt: 1,
    memoryLessons: [...input.memoryLessons],
    context,
  });
  applyPatchEdits(input.repoPath, proposerResult.proposal.edits);
  input.onUsage(proposerResult);

  return {
    stdout: JSON.stringify({
      summary: proposerResult.proposal.summary,
      modelId: proposerResult.modelId,
    }),
    stderr: "",
    exitCode: 0,
    durationMs: proposerResult.latencyMs,
  };
}

async function runMechanicStep(input: {
  repoPath: string;
  issue: IssueItem;
  checkpoint: RunCheckpoint;
  checkpointStore: CheckpointStore;
  options: OmegaCrewRunOptions;
  logger: RunLogger;
  workerMode: WorkerMode;
  state: ShiftState;
  onState: (state: ShiftState) => void;
}): Promise<{
  checkpoint: RunCheckpoint;
  output: Record<string, unknown>;
}> {
  const {
    repoPath,
    issue,
    checkpointStore,
    options,
    logger,
    workerMode,
  } = input;
  let checkpoint = input.checkpoint;
  let state = input.state;
  const progress = getIssueProgress(checkpoint, issue.id);
  const mechanicCompleted = hasCompletedStep(
    checkpoint,
    "mechanic_fixing",
    issue.id,
  );

  if (mechanicCompleted && progress?.tirion !== undefined) {
    if (progress.branch !== undefined) {
      const branch = progress.branch.branch;
      if (await branchExists(repoPath, branch)) {
        const current = await getCurrentBranch(repoPath);
        if (current !== branch) {
          await switchBranch(repoPath, branch);
        }
      }
    }
    return {
      checkpoint,
      output: {
        issueId: issue.id,
        status: progress.tirion.status,
        branch: progress.branch?.branch ?? null,
        skipped: true,
      },
    };
  }

  const branchResult = await ensureBranchReady({
    repoPath,
    issue,
    checkpoint,
    checkpointStore,
    options,
    mechanicCompleted,
  });
  checkpoint = branchResult.checkpoint;
  const snapshot = branchResult.snapshot;

  checkpoint = await checkpointStore.recordStep(checkpoint, {
    step: "mechanic_fixing",
    status: "running",
    issueId: issue.id,
    currentIssueId: issue.id,
    now: nowIso(options),
  });

  let recalledLessons: MemoryLesson[] = [];
  try {
    recalledLessons = await checkpointStore.memory.recallLessons(issue);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`Memory recall unavailable for ${issue.id}: ${message}`);
  }
  if (recalledLessons.length > 0) {
    state = {
      ...state,
      totals: {
        ...state.totals,
        memoryHits: state.totals.memoryHits + recalledLessons.length,
      },
    };
    input.onState(state);
    logger.info(
      `MEMORY_RECALLED issue=${issue.id} lessons=${recalledLessons.length}`,
    );
  }

  const prompt = buildTirionPrompt({
    issue,
    repoPath,
    memoryLessons: recalledLessons,
    maxFilesChanged: Number.parseInt(
      process.env.SIDECAR_MAX_FILES_CHANGED ?? "",
      10,
    ) || 2,
    maxLinesChanged: Number.parseInt(
      process.env.SIDECAR_MAX_LINES_CHANGED ?? "",
      10,
    ) || 60,
  });
  let apiUsage: ProposerResult | undefined;
  let result: TirionRunResult;

  try {
    if (options.mechanicHandler !== undefined) {
      result = await options.mechanicHandler({
        runId: checkpoint.runId,
        repoPath,
        issue,
        prompt,
        branch: snapshot.branch,
      });
    } else {
      result = await runTirionWorker({
        repoPath,
        prompt,
        binary: options.tirionBin,
        timeoutMs: options.tirionTimeoutMs,
        workerMode,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(workerMode === "api"
          ? {
              apiFallback: async (fallbackInput) =>
                runApiMechanicFallback({
                  options,
                  issue,
                  prompt: fallbackInput.prompt,
                  repoPath: fallbackInput.repoPath,
                  snapshot,
                  memoryLessons: recalledLessons,
                  onUsage: (usageResult) => {
                    apiUsage = usageResult;
                  },
                }),
            }
          : {}),
      });
    }
  } catch (error) {
    result = tirionErrorResult(
      error,
      workerMode,
      options.tirionBin ?? "tirion",
      prompt,
    );
  }

  logger.tirionExecution(issue.id, result);

  if (apiUsage !== undefined && result.status === "succeeded") {
    const cost = apiUsage.usage.costUsd ?? usageCostUsd(apiUsage.usage);
    state = {
      ...state,
      model: apiUsage.modelId,
      updatedAt: nowIso(options),
      totals: {
        ...state.totals,
        tokensIn: state.totals.tokensIn + apiUsage.usage.promptTokens,
        tokensOut: state.totals.tokensOut + apiUsage.usage.completionTokens,
        costUsd: state.totals.costUsd + cost,
      },
    };
    input.onState(state);
  }

  checkpoint = upsertIssueProgress(
    checkpoint,
    issue.id,
    {
      status: "mechanic_fixing",
      tirion: result,
      branch: branchSnapshotFromAttempt(snapshot),
    },
    nowIso(options),
  );
  const succeeded = result.status === "succeeded";
  checkpoint = await checkpointStore.recordStep(checkpoint, {
    step: "mechanic_fixing",
    status: succeeded ? "completed" : "failed",
    issueId: issue.id,
    nextStep: "oracles_verifying",
    evidence: result.error ?? result.status,
    now: nowIso(options),
  });
  await options.onStepTransition?.(checkpoint, "oracles_verifying");

  return {
    checkpoint,
    output: {
      issueId: issue.id,
      status: result.status,
      branch: snapshot.branch,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      skipped: false,
    },
  };
}

async function recordFailureLesson(input: {
  checkpoint: RunCheckpoint;
  checkpointStore: CheckpointStore;
  issue: IssueItem;
  reason: string;
  suffix: string;
  logger: RunLogger;
}): Promise<void> {
  const { issue } = input;
  try {
    await input.checkpointStore.memory.recordLesson({
      runId: input.checkpoint.runId,
      issueId: issue.id,
      lesson: {
        id: `${issue.id}-${input.suffix}`,
        scope: issue.filePath,
        lesson: input.reason,
        hits: 0,
        filePath: issue.filePath,
        ...(issue.symbol === undefined ? {} : { symbol: issue.symbol }),
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    input.logger.warn(
      `Failed to record memory lesson for ${issue.id}: ${message}`,
    );
  }
}

async function quarantineMechanicFailure(input: {
  repoPath: string;
  issue: IssueItem;
  checkpoint: RunCheckpoint;
  checkpointStore: CheckpointStore;
  options: OmegaCrewRunOptions;
  logger: RunLogger;
  state: ShiftState;
  onState: (state: ShiftState) => void;
}): Promise<{
  checkpoint: RunCheckpoint;
  state: ShiftState;
  output: Record<string, unknown>;
}> {
  const { repoPath, issue, checkpointStore, options, logger } = input;
  let checkpoint = input.checkpoint;
  let state = input.state;
  const progress = getIssueProgress(checkpoint, issue.id);
  const tirion = progress?.tirion;
  const reason = `Mechanic worker failed: ${tirion?.error ?? tirion?.status ?? "unknown error"}`;
  const snapshot =
    progress?.branch === undefined
      ? undefined
      : snapshotFromBranch(repoPath, issue.id, progress.branch);
  const rollback =
    snapshot === undefined
      ? { rollbackConfirmed: true }
      : await safeAbortAttempt(snapshot);
  const now = nowIso(options);
  const entry = buildQuarantineEntry({
    issue: issue,
    failedGates: ["tirion"],
    reason:
      rollback.error === undefined
        ? reason
        : `${reason}; rollback error: ${rollback.error}`,
    diffStats: EMPTY_DIFF_STATS,
    rollbackConfirmed: rollback.rollbackConfirmed,
  });

  checkpoint = upsertIssueProgress(
    checkpoint,
    issue.id,
    { status: "quarantined", quarantine: entry },
    now,
  );
  await recordFailureLesson({
    checkpoint,
    checkpointStore,
    issue,
    reason,
    suffix: "mechanic-final",
    logger,
  });
  checkpoint = await checkpointStore.recordStep(checkpoint, {
    step: "quarantined",
    status: "completed",
    issueId: issue.id,
    nextStep: "reported",
    evidence: entry.reason,
    now,
  });
  state = updateIssueStatus(state, issue.id, "quarantined", now);
  state = addQuarantine(state, entry);
  input.onState(state);
  await options.onStepTransition?.(checkpoint, "reported");
  logger.info(
    `QUARANTINED issue=${issue.id} gates=${entry.failedGates.join(",")} reason=${entry.reason}`,
  );
  return {
    checkpoint,
    state,
    output: {
      issueId: issue.id,
      status: "quarantined",
      failedGates: entry.failedGates,
      reason: entry.reason,
    },
  };
}

interface GatekeeperStepContext {
  repoPath: string;
  issue: IssueItem;
  checkpoint: RunCheckpoint;
  checkpointStore: CheckpointStore;
  options: OmegaCrewRunOptions;
  logger: RunLogger;
  state: ShiftState;
  onState: (state: ShiftState) => void;
  sonarClient: SonarQubeCloudClient;
  runDir: string;
}

interface GatekeeperStepResult {
  checkpoint: RunCheckpoint;
  state: ShiftState;
  output: Record<string, unknown>;
}

async function finalizeReportedIssue(
  context: GatekeeperStepContext,
): Promise<GatekeeperStepResult> {
  const { issue, checkpointStore, options, logger, runDir } = context;
  let checkpoint = context.checkpoint;
  let state = context.state;
  const now = nowIso(options);
  const finalProgress = getIssueProgress(checkpoint, issue.id);
  const completedIssueIds = uniqueStrings([
    ...checkpoint.completedIssueIds,
    issue.id,
  ]);
  const quarantinedIssueIds = uniqueStrings([
    ...checkpoint.quarantinedIssueIds,
    ...(finalProgress?.status === "quarantined" ? [issue.id] : []),
  ]);
  checkpoint = upsertIssueProgress(
    checkpoint,
    issue.id,
    { status: "reported" },
    now,
  );
  checkpoint = await checkpointStore.recordStep(checkpoint, {
    step: "reported",
    status: "completed",
    issueId: issue.id,
    nextStep: "reported",
    evidence: finalProgress?.commitSha ?? finalProgress?.quarantine?.reason,
    now,
  });
  checkpoint = await checkpointStore.save({
    ...checkpoint,
    completedIssueIds,
    quarantinedIssueIds,
    processedCount: checkpoint.processedCount + 1,
    updatedAt: now,
  });
  state = saveLegacyShiftState(runDir, state);
  context.onState(state);
  logger.handoff("Gatekeeper", "Reporter", issue.id);
  await options.onStepTransition?.(checkpoint, "reported");

  return {
    checkpoint,
    state,
    output: {
      issueId: issue.id,
      status: finalProgress?.status ?? "reported",
      commitSha: finalProgress?.commitSha ?? null,
      quarantine: finalProgress?.quarantine?.reason ?? null,
    },
  };
}

async function runGatekeeperOraclePhase(
  context: GatekeeperStepContext,
  snapshot: GitAttemptSnapshot,
): Promise<{
  checkpoint: RunCheckpoint;
  oracleResults: OracleResult[];
  flakyTests: string[];
}> {
  const { repoPath, issue, checkpointStore, options, state } = context;
  let checkpoint = context.checkpoint;
  const progress = getIssueProgress(checkpoint, issue.id);

  if (hasCompletedStep(checkpoint, "oracles_verifying", issue.id)) {
    return {
      checkpoint,
      oracleResults: progress?.oracleResults ?? [],
      flakyTests: progress?.flakyTests ?? [],
    };
  }

  checkpoint = await checkpointStore.recordStep(checkpoint, {
    step: "oracles_verifying",
    status: "running",
    issueId: issue.id,
    currentIssueId: issue.id,
    now: nowIso(options),
  });
  const diffStats = await getDiffStats(repoPath, snapshot.baseCommit);
  const oracleOptions: GatekeeperOracleOptions = {
    repoPath,
    issue,
    baseline: state.baseline,
    baseRef: snapshot.baseCommit,
    diffStats,
    typecheckCommand: options.typecheckCommand,
    lintCommand: options.lintCommand,
    testCommand: options.testCommand,
    timeoutMs: options.timeoutMs,
    onGateResult: options.onGateResult,
    oracleRunner: options.oracleRunner,
  };
  const evaluation = await runGatekeeperOracles(oracleOptions);
  checkpoint = upsertIssueProgress(
    checkpoint,
    issue.id,
    {
      status: "oracles_verifying",
      diffStats,
      oracleResults: evaluation.oracleResults,
      flakyTests: evaluation.flakyTests,
    },
    nowIso(options),
  );
  checkpoint = await checkpointStore.recordStep(checkpoint, {
    step: "oracles_verifying",
    status: "completed",
    issueId: issue.id,
    nextStep: "sonarqube_gated",
    evidence: evaluation.oracleResults
      .map((result) => `${result.gate}:${result.passed ? "pass" : "fail"}`)
      .join(", "),
    now: nowIso(options),
  });
  await options.onStepTransition?.(checkpoint, "sonarqube_gated");

  return {
    checkpoint,
    oracleResults: evaluation.oracleResults,
    flakyTests: evaluation.flakyTests,
  };
}

async function runGatekeeperSonarPhase(
  context: GatekeeperStepContext,
  oracleResults: readonly OracleResult[],
  flakyTests: readonly string[],
): Promise<{
  checkpoint: RunCheckpoint;
  evaluation: ReturnType<typeof evaluateGatekeeper>;
}> {
  const {
    issue,
    checkpointStore,
    options,
    logger,
    state,
    sonarClient,
  } = context;
  let checkpoint = context.checkpoint;
  const progress = getIssueProgress(checkpoint, issue.id);

  if (hasCompletedStep(checkpoint, "sonarqube_gated", issue.id)) {
    const sonar = progress?.sonar ?? checkpoint.sonar;
    if (sonar === undefined) {
      throw new Error(`Missing SonarQube gate result for issue ${issue.id}`);
    }
    return {
      checkpoint,
      evaluation: evaluateGatekeeper(
        progress?.oracleResults ?? oracleResults,
        progress?.flakyTests ?? flakyTests,
        sonar,
      ),
    };
  }

  checkpoint = await checkpointStore.recordStep(checkpoint, {
    step: "sonarqube_gated",
    status: "running",
    issueId: issue.id,
    currentIssueId: issue.id,
    now: nowIso(options),
  });
  const priorSonar = checkpoint.sonar ?? state.sonar;
  const gateResult = await runSonarGate(sonarClient, nowIso(options));
  const sonar =
    priorSonar?.initialOpenIssues === undefined
      ? gateResult
      : { ...gateResult, initialOpenIssues: priorSonar.initialOpenIssues };
  const evaluation = evaluateGatekeeper(oracleResults, flakyTests, sonar);
  checkpoint = await checkpointStore.recordSonar(checkpoint, sonar);
  checkpoint = upsertIssueProgress(
    checkpoint,
    issue.id,
    {
      status: "sonarqube_gated",
      sonar,
      oracleResults: [...oracleResults],
      flakyTests: [...flakyTests],
    },
    nowIso(options),
  );
  checkpoint = await checkpointStore.recordStep(checkpoint, {
    step: "sonarqube_gated",
    status: "completed",
    issueId: issue.id,
    nextStep: evaluation.passed ? "committed" : "quarantined",
    evidence: `${sonar.configured ? `sonar=${sonar.status} ` : ""}local=${evaluation.passed ? "pass" : "fail"}`,
    now: nowIso(options),
  });
  logger.sonarGate(sonar, issue.id);
  await options.onStepTransition?.(
    checkpoint,
    evaluation.passed ? "committed" : "quarantined",
  );

  return { checkpoint, evaluation };
}

async function commitVerifiedIssue(
  context: GatekeeperStepContext,
  snapshot: GitAttemptSnapshot,
  oracleResults: readonly OracleResult[],
): Promise<{ checkpoint: RunCheckpoint; state: ShiftState }> {
  const { repoPath, issue, checkpointStore, options, logger } = context;
  let checkpoint = context.checkpoint;
  let state = context.state;
  const now = nowIso(options);
  const progress = getIssueProgress(checkpoint, issue.id);
  const currentBranch = await getCurrentBranch(repoPath);
  if (currentBranch !== snapshot.branch) {
    throw new Error(
      `Refusing to commit outside isolated branch ${snapshot.branch} (current: ${currentBranch})`,
    );
  }
  const commitSha = await commitAll(repoPath, `sidecar: fix ${issue.id}`);
  await switchBranch(repoPath, snapshot.baseBranch);

  const fixedBranch = {
    issueId: issue.id,
    branch: snapshot.branch,
    commitSha,
    filesChanged: (progress?.diffStats ?? EMPTY_DIFF_STATS).filesChanged,
    diffStats: progress?.diffStats ?? EMPTY_DIFF_STATS,
    costUsd: 0,
    latencyMs: progress?.tirion?.durationMs ?? 0,
    oracleResults: [...oracleResults],
  };
  let prUrl: string | undefined;

  if (options.openPr === true) {
    const handoff = await openOrUpdatePullRequest(fixedBranch, {
      repoPath,
      baseBranch: options.prBaseBranch,
      runner: options.commandRunner,
    });
    prUrl = pullRequestUrl(handoff);
    logger.info(
      `PR_HANDOFF issue=${issue.id} status=${handoff.status}${
        handoff.url === undefined ? "" : ` url=${handoff.url}`
      }${
        handoff.reason === undefined ? "" : ` reason=${handoff.reason}`
      }`,
    );
  }

  checkpoint = upsertIssueProgress(
    checkpoint,
    issue.id,
    {
      status: "committed",
      commitSha,
      ...(prUrl === undefined ? {} : { prUrl }),
    },
    now,
  );
  checkpoint = await checkpointStore.recordStep(checkpoint, {
    step: "committed",
    status: "completed",
    issueId: issue.id,
    nextStep: "reported",
    evidence: commitSha,
    now,
  });
  state = updateIssueStatus(state, issue.id, "fixed", now);
  state = addFixedBranch(state, {
    ...fixedBranch,
    ...(prUrl === undefined ? {} : { prUrl }),
  });
  state = recordSlopIncidentForIssue(
    state,
    issue,
    oracleResults,
    now,
  );
  context.onState(state);
  logger.info(
    `COMMITTED issue=${issue.id} branch=${snapshot.branch} commit=${commitSha}`,
  );
  return { checkpoint, state };
}

async function quarantineGatekeeperIssue(
  context: GatekeeperStepContext,
  snapshot: GitAttemptSnapshot,
  evaluation: ReturnType<typeof evaluateGatekeeper>,
  oracleResults: readonly OracleResult[],
  sonar: SonarQualityGate,
  reasonOverride?: string | undefined,
): Promise<{ checkpoint: RunCheckpoint; state: ShiftState }> {
  const { issue, checkpointStore, options, logger } = context;
  let checkpoint = context.checkpoint;
  let state = context.state;
  const progress = getIssueProgress(checkpoint, issue.id);
  const now = nowIso(options);
  const rollback = await safeAbortAttempt(snapshot);
  const reason =
    reasonOverride ??
    gatekeeperFailureReason(
      oracleResults,
      evaluation.failedGates,
      sonar,
    );
  const stateWithSlop = recordSlopIncidentForIssue(
    state,
    issue,
    oracleResults,
    now,
  );
  const entry = buildQuarantineEntry({
    issue,
    failedGates: evaluation.failedGates,
    reason:
      rollback.error === undefined
        ? reason
        : `${reason}; rollback error: ${rollback.error}`,
    diffStats: progress?.diffStats ?? EMPTY_DIFF_STATS,
    rollbackConfirmed: rollback.rollbackConfirmed,
    slopIncidents: stateWithSlop.slopCaught.filter(
      (incident) => incident.issueId === issue.id,
    ),
  });
  checkpoint = upsertIssueProgress(
    checkpoint,
    issue.id,
    { status: "quarantined", quarantine: entry },
    now,
  );
  await recordFailureLesson({
    checkpoint,
    checkpointStore,
    issue,
    reason,
    suffix: "gatekeeper-final",
    logger,
  });
  checkpoint = await checkpointStore.recordStep(checkpoint, {
    step: "quarantined",
    status: "completed",
    issueId: issue.id,
    nextStep: "reported",
    evidence: entry.reason,
    now,
  });
  state = updateIssueStatus(stateWithSlop, issue.id, "quarantined", now);
  state = addQuarantine(state, entry);
  context.onState(state);
  logger.info(
    `QUARANTINED issue=${issue.id} gates=${entry.failedGates.join(",")} reason=${entry.reason}`,
  );
  return { checkpoint, state };
}

async function runGatekeeperStep(
  input: GatekeeperStepContext,
): Promise<GatekeeperStepResult> {
  const { repoPath, issue } = input;
  let checkpoint = input.checkpoint;
  let state = input.state;
  const progress = getIssueProgress(checkpoint, issue.id);

  if (progress?.status === "reported") {
    return {
      checkpoint,
      state,
      output: { issueId: issue.id, status: "reported", skipped: true },
    };
  }

  const terminalWithoutReport =
    progress?.status === "committed" || progress?.status === "quarantined";

  if (terminalWithoutReport) {
    if (progress?.status === "committed" && progress.branch !== undefined) {
      const currentBranch = await getCurrentBranch(repoPath);
      if (currentBranch !== progress.branch.baseBranch) {
        await switchBranch(repoPath, progress.branch.baseBranch);
      }
    }
    input.onState(state);
    return finalizeReportedIssue({ ...input, checkpoint, state });
  }

  if (progress?.tirion !== undefined && progress.tirion.status !== "succeeded") {
    const quarantined = await quarantineMechanicFailure({
      repoPath,
      issue,
      checkpoint,
      checkpointStore: input.checkpointStore,
      options: input.options,
      logger: input.logger,
      state,
      onState: input.onState,
    });
    checkpoint = quarantined.checkpoint;
    state = quarantined.state;
    return finalizeReportedIssue({ ...input, checkpoint, state });
  }

  const branch = progress?.branch;
  if (branch === undefined) {
    throw new Error(`Missing branch snapshot for issue ${issue.id}`);
  }
  const snapshot = snapshotFromBranch(repoPath, issue.id, branch);
  const oraclePhase = await runGatekeeperOraclePhase(
    { ...input, checkpoint, state },
    snapshot,
  );
  checkpoint = oraclePhase.checkpoint;
  const sonarPhase = await runGatekeeperSonarPhase(
    { ...input, checkpoint, state },
    oraclePhase.oracleResults,
    oraclePhase.flakyTests,
  );
  checkpoint = sonarPhase.checkpoint;
  const progressAfterSonar = getIssueProgress(checkpoint, issue.id);
  const sonar = progressAfterSonar?.sonar ?? checkpoint.sonar;
  const changedFiles = (progressAfterSonar?.diffStats ?? EMPTY_DIFF_STATS)
    .filesChanged;

  if (sonar === undefined) {
    throw new Error(`Missing SonarQube gate result for issue ${issue.id}`);
  }

  if (sonarPhase.evaluation.passed && changedFiles > 0) {
    const committed = await commitVerifiedIssue(
      { ...input, checkpoint, state },
      snapshot,
      progressAfterSonar?.oracleResults ?? oraclePhase.oracleResults,
    );
    checkpoint = committed.checkpoint;
    state = committed.state;
  } else {
    const evaluation = sonarPhase.evaluation.passed
      ? {
          ...sonarPhase.evaluation,
          passed: false,
          failedGates: ["tirion" as GateName],
        }
      : sonarPhase.evaluation;
    const quarantined = await quarantineGatekeeperIssue(
      { ...input, checkpoint, state },
      snapshot,
      evaluation,
      progressAfterSonar?.oracleResults ?? oraclePhase.oracleResults,
      sonar,
      sonarPhase.evaluation.passed
        ? "Mechanic produced no file changes"
        : undefined,
    );
    checkpoint = quarantined.checkpoint;
    state = quarantined.state;
  }

  return finalizeReportedIssue({ ...input, checkpoint, state });
}

async function processIssueWithCrew(input: {
  repoPath: string;
  issue: IssueItem;
  checkpoint: RunCheckpoint;
  checkpointStore: CheckpointStore;
  options: OmegaCrewRunOptions;
  logger: RunLogger;
  workerMode: WorkerMode;
  state: ShiftState;
  sonarClient: SonarQubeCloudClient;
  scoutResult: ScoutResult;
  runDir: string;
}): Promise<{
  checkpoint: RunCheckpoint;
  state: ShiftState;
}> {
  let checkpoint = input.checkpoint;
  let state = input.state;
  const setCheckpoint = (next: RunCheckpoint): void => {
    checkpoint = next;
  };
  const setState = (next: ShiftState): void => {
    state = next;
  };

  const crew = createSidecarOmegaCrew({
    handlers: {
      scout: () => ({
        runId: checkpoint.runId,
        issueId: input.issue.id,
        queueSize: checkpoint.queue.length,
        sonarStatus: checkpoint.sonar?.status ?? input.scoutResult.sonar.status,
        cached: true,
      }),
      mechanic: async () => {
        const result = await runMechanicStep({
          repoPath: input.repoPath,
          issue: input.issue,
          checkpoint,
          checkpointStore: input.checkpointStore,
          options: input.options,
          logger: input.logger,
          workerMode: input.workerMode,
          state,
          onState: setState,
        });
        setCheckpoint(result.checkpoint);
        return result.output;
      },
      gatekeeper: async () => {
        const result = await runGatekeeperStep({
          repoPath: input.repoPath,
          issue: input.issue,
          checkpoint,
          checkpointStore: input.checkpointStore,
          options: input.options,
          logger: input.logger,
          state,
          onState: setState,
          sonarClient: input.sonarClient,
          runDir: input.runDir,
        });
        setCheckpoint(result.checkpoint);
        setState(result.state);
        return result.output;
      },
    },
    onHandoff: (from, to) => {
      const label = (value: string): "Scout" | "Mechanic" | "Gatekeeper" => {
        if (value === "scout") {
          return "Scout";
        }
        if (value === "mechanic") {
          return "Mechanic";
        }
        return "Gatekeeper";
      };
      input.logger.handoff(label(from), label(to), input.issue.id);
    },
  });

  input.logger.handoffChain(input.issue.id);
  const crewResult = await crew.run({
    runId: checkpoint.runId,
    issueId: input.issue.id,
  });

  // The Omega runtime maps a thrown tool error to an error tool result, and the
  // deterministic provider echoes that text as the agent's answer, so a failed
  // Mechanic or Gatekeeper tool would otherwise end the crew kickoff "successfully".
  // Fail closed: an issue the crew finished must carry a Gatekeeper verdict.
  const finalProgress = getIssueProgress(checkpoint, input.issue.id);
  if (finalProgress?.status !== "reported") {
    throw new Error(
      `Omega crew finished issue ${input.issue.id} without a Gatekeeper verdict (progress=${finalProgress?.status ?? "missing"}); mechanic output: ${JSON.stringify(
        crewResult.outputs.mechanic,
      )}; gatekeeper output: ${JSON.stringify(crewResult.outputs.gatekeeper)}`,
    );
  }

  return { checkpoint, state };
}

async function excludeBranchBackedIssues(
  repoPath: string,
  issues: readonly IssueItem[],
  checkpoint: RunCheckpoint,
): Promise<{ queue: IssueItem[]; skipped: IssueItem[] }> {
  // A sidecar/<issueId> branch left by an earlier run or overnight cycle is a
  // finished attempt waiting for review, not a collision. Skip it instead of
  // failing createBranchIsolation, and surface it in Needs You. Issues that
  // already have progress in this checkpoint keep their resume path.
  const existing = new Set<string>();

  await Promise.all(
    issues.map(async (issue) => {
      if (getIssueProgress(checkpoint, issue.id) !== undefined) {
        return;
      }
      if (await branchExists(repoPath, getAttemptBranchName(issue.id))) {
        existing.add(issue.id);
      }
    }),
  );

  return {
    queue: issues.filter((issue) => !existing.has(issue.id)),
    skipped: issues.filter((issue) => existing.has(issue.id)),
  };
}

async function runScoutStep(input: {
  repoPath: string;
  checkpoint: RunCheckpoint;
  checkpointStore: CheckpointStore;
  options: OmegaCrewRunOptions;
  logger: RunLogger;
  sonarClient: SonarQubeCloudClient;
  runDir: string;
}): Promise<{
  checkpoint: RunCheckpoint;
  state: ShiftState;
  scoutResult: ScoutResult;
}> {
  const { repoPath, checkpointStore, options, logger, sonarClient, runDir } =
    input;
  let checkpoint = input.checkpoint;
  let scoutResult: ScoutResult | undefined;
  const scoutCrew = createSidecarOmegaCrew({
    handlers: {
      scout: async () => {
        scoutResult =
          options.scoutHandler === undefined
            ? await runScout({
                repoPath,
                sonarClient,
                typecheckCommand: options.typecheckCommand,
                lintCommand: options.lintCommand,
                testCommand: options.testCommand,
                timeoutMs: options.timeoutMs,
              })
            : await options.scoutHandler();
        return scoutResult;
      },
      mechanic: () => ({ skipped: true, phase: "scout" }),
      gatekeeper: () => ({ skipped: true, phase: "scout" }),
    },
  });
  await scoutCrew.run({
    runId: checkpoint.runId,
    issueId: "shift",
  });

  if (scoutResult === undefined) {
    throw new Error("Scout agent did not produce a chore queue");
  }

  const filteredIssues = filterIssuesForRun(scoutResult.queue, options);
  const branchBacked = await excludeBranchBackedIssues(
    repoPath,
    filteredIssues,
    checkpoint,
  );
  const filteredQueue = branchBacked.queue;
  const baselineCount =
    scoutResult.baseline.failingTests.length +
    scoutResult.baseline.slopFingerprints.length +
    scoutResult.baseline.typecheckDiagnostics.length +
    scoutResult.baseline.lintDiagnostics.length;
  checkpoint = await checkpointStore.recordQueue(
    checkpoint,
    filteredQueue,
    baselineCount,
  );
  checkpoint = await checkpointStore.recordSonar(checkpoint, scoutResult.sonar);
  const modelForState =
    options.model ??
    (checkpoint.workerMode === "api"
      ? resolveModelForTask("patch_generation").modelId
      : undefined);
  const skippedBranches = branchBacked.skipped.map((issue) =>
    getAttemptBranchName(issue.id),
  );
  let state = stateFromCheckpoint(
    checkpoint,
    repoPath,
    checkpoint.workerMode,
    scoutResult.baseline,
    modelForState,
  );
  if (skippedBranches.length > 0) {
    state = {
      ...state,
      needsYou: uniqueStrings([
        ...(state.needsYou ?? []),
        ...skippedBranches.map(
          (branch) =>
            `Ready for your review/merge: ${branch} from an earlier run`,
        ),
      ]),
    };
  }
  state = saveLegacyShiftState(runDir, state);
  const nextStep: StepName =
    filteredQueue.length === 0 ? "reported" : "branch_ready";
  const sonarSummary = scoutResult.sonar.configured
    ? ` sonar=${scoutResult.sonarIssueCount} sonarGate=${scoutResult.sonar.status}`
    : "";
  const existingSummary =
    skippedBranches.length > 0
      ? ` existingBranches=${skippedBranches.length}`
      : "";
  checkpoint = await checkpointStore.recordStep(checkpoint, {
    step: "scouted",
    status: "completed",
    nextStep,
    evidence: `local=${scoutResult.localIssueCount}${sonarSummary} queued=${filteredQueue.length}${existingSummary}`,
    now: nowIso(options),
  });
  logger.info(
    `SCOUTED local=${scoutResult.localIssueCount}${sonarSummary} queued=${filteredQueue.length}${existingSummary}`,
  );
  logger.sonarGate(scoutResult.sonar);
  await options.onStepTransition?.(checkpoint, nextStep);
  return { checkpoint, state, scoutResult };
}

async function executeIssueLoop(input: {
  repoPath: string;
  checkpoint: RunCheckpoint;
  checkpointStore: CheckpointStore;
  options: OmegaCrewRunOptions;
  logger: RunLogger;
  workerMode: WorkerMode;
  state: ShiftState;
  sonarClient: SonarQubeCloudClient;
  scoutResult: ScoutResult;
  runDir: string;
}): Promise<{
  checkpoint: RunCheckpoint;
  state: ShiftState;
  processedCount: number;
  stopReason: BudgetStopReason;
}> {
  const {
    repoPath,
    checkpointStore,
    options,
    logger,
    workerMode,
    sonarClient,
    scoutResult,
    runDir,
  } = input;
  let checkpoint = input.checkpoint;
  let state = input.state;
  let processedCount = 0;
  const issuesToProcess = selectIssuesToProcess(checkpoint, options);
  const startedAtMs = Date.parse(checkpoint.startedAt);
  const limits = {
    maxHours: options.maxHours,
    maxCostUsd: options.maxCostUsd,
    reserveUsd: options.reserveUsd,
    workerMode,
  };
  let stopReason: BudgetStopReason =
    issuesToProcess.length === 0 ? "queue_empty" : "completed";
  const orderedIssues = orderIssuesByBudget(
    issuesToProcess,
    remainingBudgetFraction({
      elapsedHours: (nowMs(options) - startedAtMs) / 3_600_000,
      costUsd: state.totals.costUsd,
      limits,
    }),
  );

  for (const issue of orderedIssues) {
    if (options.signal?.aborted === true) {
      stopReason = "signal_aborted";
      const stopped = await checkpointStore.markStopped(
        checkpoint,
        "signal_aborted",
        nowIso(options),
      );
      checkpoint = stopped.checkpoint;
      logger.crashResume(stopped.crash);
      break;
    }

    const elapsedHours = (nowMs(options) - startedAtMs) / 3_600_000;
    const budgetStop = evaluateBudgetStop({
      elapsedHours,
      costUsd: state.totals.costUsd,
      limits,
    });

    if (budgetStop !== undefined) {
      stopReason = budgetStop;
      const stopped = await checkpointStore.markStopped(
        checkpoint,
        budgetStop,
        nowIso(options),
      );
      checkpoint = stopped.checkpoint;
      logger.info(
        `STOPPED ${budgetStop} elapsedHours=${elapsedHours.toFixed(4)} costUsd=${state.totals.costUsd.toFixed(4)}`,
      );
      logger.event("shift_stopped", {
        reason: budgetStop,
        elapsedHours,
        costUsd: state.totals.costUsd,
        limit: options.maxCostUsd ?? null,
      });
      break;
    }

    const existingProgress = getIssueProgress(checkpoint, issue.id);
    checkpoint = upsertIssueProgress(
      checkpoint,
      issue.id,
      { status: existingProgress?.status ?? "pending" },
      nowIso(options),
    );
    checkpoint = await checkpointStore.save({
      ...checkpoint,
      currentIssueId: issue.id,
      updatedAt: nowIso(options),
    });
    let processed: { checkpoint: RunCheckpoint; state: ShiftState };
    try {
      processed = await processIssueWithCrew({
        repoPath,
        issue,
        checkpoint,
        checkpointStore,
        options,
        logger,
        workerMode,
        state,
        sonarClient,
        scoutResult,
        runDir,
      });
    } catch (error) {
      if (isProviderQuotaError(error)) {
        stopReason = "provider_quota";
        const stopped = await checkpointStore.markStopped(
          checkpoint,
          "provider_quota",
          nowIso(options),
        );
        checkpoint = stopped.checkpoint;
        logger.warn(
          `STOPPED provider_quota: ${error instanceof Error ? error.message : String(error)}`,
        );
        logger.event("shift_stopped", {
          reason: "provider_quota",
          message: error instanceof Error ? error.message : String(error),
        });
        break;
      }
      throw error;
    }
    checkpoint = processed.checkpoint;
    state = processed.state;
    if (getIssueProgress(checkpoint, issue.id)?.status === "reported") {
      processedCount += 1;
    }
  }

  return { checkpoint, state, processedCount, stopReason };
}

function findCheckpointForResume(
  repoPath: string,
  options: OmegaCrewRunOptions,
): RunCheckpoint | null {
  const requestedId = options.runId ?? options.shiftId;

  if (requestedId === undefined) {
    return findLatestIncompleteCheckpoint(repoPath);
  }

  const sanitized = sanitizeRunId(requestedId);
  const checkpoints = listRunCheckpoints(repoPath);
  return (
    checkpoints.find(
      (checkpoint) =>
        checkpoint.runId === requestedId ||
        checkpoint.runId === sanitized ||
        checkpoint.shiftId === requestedId,
    ) ?? null
  );
}

export async function resumeOmegaCrewShift(
  options: OmegaCrewRunOptions,
): Promise<OmegaCrewRunResult> {
  const initialCheckpoint = findCheckpointForResume(
    resolve(options.repoPath),
    options,
  );

  if (initialCheckpoint === null) {
    throw new Error(
      "No incomplete Sidecar checkpoint found under .sidecar/state",
    );
  }

  const runDir = join(options.runsDir ?? "runs", initialCheckpoint.shiftId);
  const lock = acquireShiftLock(runDir);

  try {
    return await resumeOmegaCrewShiftUnlocked(options);
  } finally {
    lock.release();
  }
}

async function resumeOmegaCrewShiftUnlocked(
  options: OmegaCrewRunOptions,
): Promise<OmegaCrewRunResult> {
  const initialCheckpoint = findCheckpointForResume(
    resolve(options.repoPath),
    options,
  );

  if (initialCheckpoint === null) {
    throw new Error(
      "No incomplete Sidecar checkpoint found under .sidecar/state",
    );
  }

  const repoPath = resolve(initialCheckpoint.repoPath);
  const runsDir = options.runsDir ?? "runs";
  const runDir = join(runsDir, initialCheckpoint.shiftId);
  const logger =
    options.logger ?? new RunLogger({ runsDir, now: options.now });
  const memory =
    options.memory ??
    new SidecarOmegaMemory(
      join(repoPath, SIDECAR_MEMORY_DIR, SIDECAR_MEMORY_FILE),
    );
  const checkpointStore = new CheckpointStore({
    repoPath,
    runId: initialCheckpoint.runId,
    memory,
  });
  let checkpoint = initialCheckpoint;
  let state = loadOrCreateState(
    runDir,
    checkpoint,
    repoPath,
    checkpoint.workerMode,
    options.model,
  );
  state = reconcileStateFromCheckpoint(state, checkpoint);
  const workerMode = options.worker ?? checkpoint.workerMode;
  const sonarClient =
    options.sonarClient ??
    new SonarQubeCloudClient({
      enabled: readShiftConfig(repoPath)?.sonar === true,
    });

  if (checkpoint.status === "completed") {
    const report = writeDualMorningReport(runDir, state);
    return {
      state,
      runDir,
      processedCount: 0,
      markdownPath: report.markdownPath,
      htmlPath: report.htmlPath,
      checkpointPath: checkpointStore.checkpointPath,
      logPaths: logger.paths,
    };
  }

  ensureGitExcluded(repoPath, SIDECAR_GIT_EXCLUDES);

  if (checkpoint.status === "running") {
    const stopped = await checkpointStore.markStopped(
      checkpoint,
      "process_terminated",
      checkpoint.updatedAt,
    );
    checkpoint = stopped.checkpoint;
  }

  const resumed = await checkpointStore.markResumed(
    checkpoint,
    nowIso(options),
  );
  checkpoint = resumed.checkpoint;
  logger.crashResume(resumed.crash);

  let scoutResult: ScoutResult;

  if (!hasCompletedStep(checkpoint, "scouted")) {
    const scoutStep = await runScoutStep({
      repoPath,
      checkpoint,
      checkpointStore,
      options,
      logger,
      sonarClient,
      runDir,
    });
    checkpoint = scoutStep.checkpoint;
    state = scoutStep.state;
    scoutResult = scoutStep.scoutResult;
  } else {
    scoutResult = {
      queue: checkpoint.queue,
      baseline: state.baseline,
      sonar: checkpoint.sonar ?? state.sonar ?? notConfiguredQualityGate(),
      localIssueCount: checkpoint.queue.length,
      sonarIssueCount: 0,
      ...(checkpoint.sonar?.initialOpenIssues === undefined
        ? {}
        : { initialOpenIssues: checkpoint.sonar.initialOpenIssues }),
    };
  }

  const loop = await executeIssueLoop({
    repoPath,
    checkpoint,
    checkpointStore,
    options,
    logger,
    workerMode,
    state,
    sonarClient,
    scoutResult,
    runDir,
  });
  checkpoint = loop.checkpoint;
  state = loop.state;

  return finalizeRun({
    state,
    checkpoint,
    checkpointStore,
    runDir,
    logger,
    sonarClient,
    options,
    processedCount: loop.processedCount,
    stopReason: loop.stopReason,
  });
}

export async function runOmegaCrewShift(
  options: OmegaCrewRunOptions,
): Promise<OmegaCrewRunResult> {
  const repoPath = resolve(options.repoPath);

  if (options.resume === true) {
    const incomplete = findCheckpointForResume(repoPath, options);
    if (incomplete !== null) {
      return resumeOmegaCrewShift({ ...options, repoPath });
    }
  }

  const requestedRunId = options.runId ?? options.shiftId ?? createRunId();
  const runId = sanitizeRunId(requestedRunId);
  const shiftId = options.shiftId ?? runId;
  const runDir = join(options.runsDir ?? "runs", shiftId);
  const lock = acquireShiftLock(runDir);

  try {
    return await runOmegaCrewShiftUnlocked(options);
  } finally {
    lock.release();
  }
}

async function runOmegaCrewShiftUnlocked(
  options: OmegaCrewRunOptions,
): Promise<OmegaCrewRunResult> {
  const repoPath = resolve(options.repoPath);

  if (options.resume === true) {
    const incomplete = findCheckpointForResume(repoPath, options);
    if (incomplete !== null) {
      return resumeOmegaCrewShift({ ...options, repoPath });
    }
  }

  const requestedRunId = options.runId ?? options.shiftId ?? createRunId();
  const runId = sanitizeRunId(requestedRunId);
  const shiftId = options.shiftId ?? runId;
  const runsDir = options.runsDir ?? "runs";
  const runDir = join(runsDir, shiftId);
  const workerMode = options.worker ?? "tirion";
  const logger =
    options.logger ?? new RunLogger({ runsDir, now: options.now });
  ensureGitExcluded(repoPath, SIDECAR_GIT_EXCLUDES);
  mkdirSync(runDir, { recursive: true });
  const memory =
    options.memory ??
    new SidecarOmegaMemory(
      join(repoPath, SIDECAR_MEMORY_DIR, SIDECAR_MEMORY_FILE),
    );
  const checkpointStore = new CheckpointStore({ repoPath, runId, memory });
  let checkpoint = createRunCheckpoint({
    runId,
    shiftId,
    repoPath,
    workerMode,
    now: nowIso(options),
    logPaths: logger.paths,
  });
  checkpoint = await checkpointStore.initialize(checkpoint);
  logger.shiftStarted({ shiftId, repoPath, workerMode });
  const sonarClient =
    options.sonarClient ??
    new SonarQubeCloudClient({
      enabled: readShiftConfig(repoPath)?.sonar === true,
    });
  const scoutStep = await runScoutStep({
    repoPath,
    checkpoint,
    checkpointStore,
    options,
    logger,
    sonarClient,
    runDir,
  });
  checkpoint = scoutStep.checkpoint;
  let state = scoutStep.state;

  if (options.dryRun === true) {
    const sonarSummary = scoutStep.scoutResult.sonar.configured
      ? ` sonar=${scoutStep.scoutResult.sonar.status}`
      : "";
    logger.info(
      `DRY_RUN queued=${checkpoint.queue.length}${sonarSummary}`,
    );
    return finalizeRun({
      state,
      checkpoint,
      checkpointStore,
      runDir,
      logger,
      sonarClient,
      options,
      processedCount: 0,
    });
  }

  const loop = await executeIssueLoop({
    repoPath,
    checkpoint,
    checkpointStore,
    options,
    logger,
    workerMode,
    state,
    sonarClient,
    scoutResult: scoutStep.scoutResult,
    runDir,
  });
  checkpoint = loop.checkpoint;
  state = loop.state;

  return finalizeRun({
    state,
    checkpoint,
    checkpointStore,
    runDir,
    logger,
    sonarClient,
    options,
    processedCount: loop.processedCount,
    stopReason: loop.stopReason,
  });
}
