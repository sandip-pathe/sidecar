import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { redactSecrets } from "../redact.js";
import { listRunCheckpoints } from "./checkpoint.js";
import {
  deliverMorningReportWebhook,
  writeDualMorningReport,
} from "../report/index.js";
import { createInitialShiftState, saveCheckpoint } from "../state.js";
import type {
  CrashRecoveryEntry,
  FixedBranch,
  QuarantineEntry,
  RunCheckpoint,
  RunLogPaths,
  ShiftState,
  SlopIncident,
} from "../types.js";
import { formatLogDate, RunLogger } from "./logger.js";
import {
  findResumableShiftSession,
  saveShiftSession,
  type ShiftSession,
} from "./shiftSession.js";
import {
  runOmegaCrewShift,
  type OmegaCrewRunOptions,
  type OmegaCrewRunResult,
} from "./orchestrator.js";

export interface OvernightOptions extends OmegaCrewRunOptions {
  hours: number;
  intervalMin: number;
  maxCycles?: number | undefined;
  sleep?:
    | ((milliseconds: number, signal?: AbortSignal | undefined) => Promise<void>)
    | undefined;
  cycleRunner?:
    | ((options: OmegaCrewRunOptions) => Promise<OmegaCrewRunResult>)
    | undefined;
}

export interface OvernightReportPaths {
  markdownPath: string;
  htmlPath: string;
}

export interface OvernightResult {
  cyclesRun: number;
  state: ShiftState;
  report: OvernightReportPaths;
  latestReport: OvernightReportPaths;
  logPaths: RunLogPaths;
  cycleResults: OmegaCrewRunResult[];
  stopReason: string;
}

function defaultSleep(
  milliseconds: number,
  signal?: AbortSignal | undefined,
): Promise<void> {
  return new Promise((resolveSleep) => {
    const timer = setTimeout(() => {
      if (signal !== undefined) {
        signal.removeEventListener("abort", onAbort);
      }
      resolveSleep();
    }, milliseconds);

    const onAbort = (): void => {
      clearTimeout(timer);
      resolveSleep();
    };

    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

// A killed overnight cycle leaves an incomplete `overnight-*` checkpoint.
// Resume it on the next cycle (or after a restart) so the interrupted issue
// finishes instead of being skipped because its branch already exists.
function findResumableOvernightCheckpoint(
  repoPath: string,
): RunCheckpoint | null {
  return (
    listRunCheckpoints(resolve(repoPath)).find(
      (checkpoint) =>
        checkpoint.status !== "completed" &&
        checkpoint.runId.startsWith("overnight-"),
    ) ?? null
  );
}

function uniqueBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const result: T[] = [];

  for (const item of items) {
    const itemKey = key(item);
    if (!seen.has(itemKey)) {
      seen.add(itemKey);
      result.push(item);
    }
  }

  return result;
}

function aggregateCrashRecovery(
  states: readonly ShiftState[],
): CrashRecoveryEntry[] {
  return uniqueBy(
    states.flatMap((state) => state.crashRecovery ?? []),
    (entry) => `${entry.stoppedAt}|${entry.step}|${entry.resumedAt ?? ""}`,
  );
}

function aggregateFixedBranches(
  states: readonly ShiftState[],
): FixedBranch[] {
  return uniqueBy(
    states.flatMap((state) => state.fixedBranches),
    (fixed) => `${fixed.issueId}|${fixed.branch}|${fixed.commitSha}`,
  );
}

function aggregateQuarantine(
  states: readonly ShiftState[],
): QuarantineEntry[] {
  return uniqueBy(
    states.flatMap((state) => state.quarantined),
    (entry) => `${entry.issueId}|${entry.reason}`,
  );
}

function aggregateSlop(
  states: readonly ShiftState[],
): SlopIncident[] {
  return uniqueBy(
    states.flatMap((state) => state.slopCaught),
    (incident) =>
      `${incident.issueId}|${incident.attempt}|${incident.findings
        .map((finding) => finding.fingerprint)
        .join(",")}`,
  );
}

function aggregateState(
  states: readonly ShiftState[],
  options: OvernightOptions,
  cyclesRun: number,
  clock: () => Date,
  logPaths: RunLogPaths,
): ShiftState {
  const first = states[0];
  const last = states[states.length - 1];
  const startDate = clock();
  const startedAt = first?.startedAt ?? startDate.toISOString();
  const endedAt = clock().toISOString();

  if (first === undefined || last === undefined) {
    const empty = createInitialShiftState({
      shiftId: `overnight-${formatLogDate(startDate)}`,
      repoPath: options.repoPath,
      model: options.worker === "api" ? "api-worker" : "tirion",
      now: startedAt,
    });
    return {
      ...empty,
      updatedAt: endedAt,
      cyclesRun,
      crashRecovery: [],
      flakyTests: [],
      needsYou: [],
      tirionExecutions: [],
      logPaths,
      overnight: {
        startedAt,
        endedAt,
        hours: options.hours,
        intervalMin: options.intervalMin,
        cycles: cyclesRun,
      },
    };
  }

  const initialOpenIssues = first.sonar?.initialOpenIssues;
  const finalOpenIssues =
    last.sonar?.finalOpenIssues ?? last.sonar?.initialOpenIssues;
  const issueDelta =
    initialOpenIssues === undefined || finalOpenIssues === undefined
      ? last.sonar?.issueDelta
      : finalOpenIssues - initialOpenIssues;
  const sonar =
    last.sonar === undefined
      ? undefined
      : {
          ...last.sonar,
          ...(initialOpenIssues === undefined ? {} : { initialOpenIssues }),
          ...(finalOpenIssues === undefined ? {} : { finalOpenIssues }),
          ...(issueDelta === undefined ? {} : { issueDelta }),
        };
  const totals = states.reduce(
    (sum, state) => ({
      tokensIn: sum.tokensIn + state.totals.tokensIn,
      tokensOut: sum.tokensOut + state.totals.tokensOut,
      costUsd: sum.costUsd + state.totals.costUsd,
      memoryHits: sum.memoryHits + state.totals.memoryHits,
      slopBlocked: sum.slopBlocked + state.totals.slopBlocked,
    }),
    {
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      memoryHits: 0,
      slopBlocked: 0,
    },
  );

  return {
    ...last,
    shiftId: `overnight-${formatLogDate(new Date(startedAt))}`,
    startedAt,
    updatedAt: endedAt,
    cyclesRun,
    fixedBranches: aggregateFixedBranches(states),
    quarantined: aggregateQuarantine(states),
    slopCaught: aggregateSlop(states),
    totals,
    ...(sonar === undefined ? {} : { sonar }),
    crashRecovery: aggregateCrashRecovery(states),
    flakyTests: Array.from(
      new Set(states.flatMap((state) => state.flakyTests ?? [])),
    ),
    needsYou: Array.from(
      new Set(states.flatMap((state) => state.needsYou ?? [])),
    ),
    tirionExecutions: states.flatMap(
      (state) => state.tirionExecutions ?? [],
    ),
    logPaths,
    overnight: {
      startedAt,
      endedAt,
      hours: options.hours,
      intervalMin: options.intervalMin,
      cycles: cyclesRun,
    },
  };
}

function toCycleOptions(
  options: OvernightOptions,
  shiftId: string,
  runsDir: string,
  logger: RunLogger,
  clock: () => Date,
  resume: boolean,
): OmegaCrewRunOptions {
  return {
    repoPath: options.repoPath,
    runsDir,
    shiftId,
    runId: shiftId,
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
    memory: options.memory,
    logger,
    resume,
    now: clock,
    signal: options.signal,
    onGateResult: options.onGateResult,
    onStepTransition: options.onStepTransition,
    scoutHandler: options.scoutHandler,
    mechanicHandler: options.mechanicHandler,
    oracleRunner: options.oracleRunner,
    openPr: options.openPr,
    prBaseBranch: options.prBaseBranch,
    commandRunner: options.commandRunner,
  };
}

export async function runOvernightShift(
  options: OvernightOptions,
): Promise<OvernightResult> {
  // Cookbook 41 pattern: bounded scheduled cycles with durable per-cycle
  // checkpoints, heartbeats, and a shift-level summary.
  if (!Number.isFinite(options.hours) || options.hours <= 0) {
    throw new Error("--hours must be a positive number");
  }

  if (!Number.isFinite(options.intervalMin) || options.intervalMin < 0) {
    throw new Error("--interval-min must be a non-negative number");
  }

  if (
    options.maxCycles !== undefined &&
    (!Number.isFinite(options.maxCycles) || options.maxCycles <= 0)
  ) {
    throw new Error("--max-cycles must be a positive integer");
  }

  const clock = options.now ?? (() => new Date());
  const sleep = options.sleep ?? defaultSleep;
  const runsDir = options.runsDir ?? "runs";
  mkdirSync(runsDir, { recursive: true });
  const logger =
    options.logger ?? new RunLogger({ runsDir, now: clock });
  const cycleRunner = options.cycleRunner ?? runOmegaCrewShift;
  const resumableSession = findResumableShiftSession(options.repoPath);
  const startMs =
    resumableSession === null
      ? clock().getTime()
      : Date.parse(resumableSession.startedAt);
  const durationMs = options.hours * 3_600_000;
  const intervalMs = options.intervalMin * 60_000;
  const cycleResults: OmegaCrewRunResult[] = [];
  let cyclesRun = resumableSession?.cyclesCompleted ?? 0;
  let stopReason = "hours_elapsed";
  const sessionShiftId =
    resumableSession?.shiftId ??
    `overnight-${formatLogDate(new Date(startMs))}-${startMs.toString(36)}-c1`;
  const persistSession = (
    status: ShiftSession["status"],
    cyclesCompleted: number,
    reason?: string,
  ): void => {
    saveShiftSession(options.repoPath, {
      shiftId: sessionShiftId,
      repoPath: resolve(options.repoPath),
      startedAt: new Date(startMs).toISOString(),
      hours: options.hours,
      intervalMin: options.intervalMin,
      cyclesCompleted,
      status,
      updatedAt: clock().toISOString(),
      ...(reason === undefined ? {} : { stopReason: reason }),
    });
  };
  persistSession("running", cyclesRun);

  if (resumableSession !== null) {
    logger.info(
      `SHIFT_SESSION_RESUMED shift=${sessionShiftId} cyclesCompleted=${resumableSession.cyclesCompleted} startedAt=${resumableSession.startedAt}`,
    );
    logger.event("overnight_session_resumed", {
      shiftId: sessionShiftId,
      cyclesCompleted: resumableSession.cyclesCompleted,
      startedAt: resumableSession.startedAt,
      status: resumableSession.status,
    });
  }

  logger.event("overnight_started", {
    repoPath: options.repoPath,
    startedAt: new Date(startMs).toISOString(),
    hours: options.hours,
    intervalMin: options.intervalMin,
  });

  while (
    !isAborted(options.signal) &&
    clock().getTime() - startMs < durationMs &&
    (options.maxCycles === undefined || cyclesRun < options.maxCycles)
  ) {
    cyclesRun += 1;
    const resumable = findResumableOvernightCheckpoint(options.repoPath);
    const dateStamp = formatLogDate(clock());
    const shiftId =
      resumable?.runId ??
      `overnight-${dateStamp}-${startMs.toString(36)}-c${cyclesRun}`;
    persistSession("running", cyclesRun - 1);
    if (resumable !== null) {
      logger.info(
        `RESUMING cycle=${cyclesRun} run=${resumable.runId} step=${resumable.currentStep}`,
      );
      logger.event("overnight_resumed", {
        cycle: cyclesRun,
        runId: resumable.runId,
        currentStep: resumable.currentStep,
      });
    }
    const cycleOptions = toCycleOptions(
      options,
      shiftId,
      runsDir,
      logger,
      clock,
      resumable !== null,
    );
    let cycleResult: OmegaCrewRunResult | undefined;

    try {
      cycleResult = await cycleRunner(cycleOptions);
      cycleResults.push(cycleResult);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.event("cycle_failed", {
        cycle: cyclesRun,
        error: redactSecrets(message),
      });
    }

    const elapsedMs = clock().getTime() - startMs;
    logger.cycleHeartbeat({
      cycle: cyclesRun,
      elapsedMs,
      fixed: cycleResult?.state.fixedBranches.length ?? 0,
      quarantined: cycleResult?.state.quarantined.length ?? 0,
      sonarStatus:
        cycleResult?.state.sonar?.configured === true
          ? cycleResult.state.sonar.status
          : undefined,
    });
    persistSession("running", cyclesRun);

    const pendingCount = (cycleResult?.state.issues ?? []).filter(
      (issue) => issue.status === "pending" || issue.status === "in_progress",
    ).length;
    const idleQueue =
      cycleResult !== undefined &&
      cycleResult.processedCount === 0 &&
      pendingCount === 0 &&
      cycleResult.state.fixedBranches.length === 0 &&
      cycleResult.state.quarantined.length === 0;

    if (idleQueue) {
      stopReason = "queue_empty";
      logger.event("idle_heartbeat", {
        cycle: cyclesRun,
        elapsedMs,
        reason: "queue_empty",
        cleanShutdown: true,
      });
      break;
    }

    const remainingMs = durationMs - elapsedMs;
    if (
      remainingMs <= 0 ||
      isAborted(options.signal) ||
      (options.maxCycles !== undefined && cyclesRun >= options.maxCycles)
    ) {
      stopReason = isAborted(options.signal)
        ? "signal_aborted"
        : remainingMs <= 0
          ? "hours_elapsed"
          : "max_cycles";
      break;
    }

    await sleep(Math.min(intervalMs, remainingMs), options.signal);
  }

  if (isAborted(options.signal)) {
    stopReason = "signal_aborted";
  }

  persistSession(
    stopReason === "signal_aborted" ? "stopped" : "completed",
    cyclesRun,
    stopReason,
  );

  const states = cycleResults.map((result) => result.state);
  const aggregate = aggregateState(
    states,
    options,
    cyclesRun,
    clock,
    logger.paths,
  );
  const endMs = clock().getTime();
  const overnightDir = join(runsDir, `overnight-${endMs}`);
  mkdirSync(overnightDir, { recursive: true });
  // Persist the aggregate state so `sidecar report` (no --shift) resolves to
  // the overnight summary, not the last single cycle.
  saveCheckpoint(overnightDir, aggregate);
  const report = writeDualMorningReport(overnightDir, aggregate);
  const latestReport = writeDualMorningReport(runsDir, aggregate);
  const webhook = await deliverMorningReportWebhook({
    url: process.env.WEBHOOK_URL,
    state: aggregate,
  });

  if (webhook.delivered) {
    logger.info(`WEBHOOK delivered status=${webhook.status ?? "unknown"}`);
  } else if (webhook.error !== undefined) {
    logger.warn(`WEBHOOK delivery failed: ${webhook.error}`);
  }

  logger.shiftSummary({
    shiftId: aggregate.shiftId,
    cycles: cyclesRun,
    fixed: aggregate.fixedBranches.length,
    quarantined: aggregate.quarantined.length,
    sonarStatus:
      aggregate.sonar?.configured === true
        ? aggregate.sonar.status
        : undefined,
    issueDelta:
      aggregate.sonar?.configured === true
        ? aggregate.sonar.issueDelta ?? null
        : undefined,
    reportMarkdown: report.markdownPath,
    reportHtml: report.htmlPath,
  });

  logger.event("overnight_stopped", { reason: stopReason, cyclesRun });

  return {
    cyclesRun,
    state: aggregate,
    report,
    latestReport,
    logPaths: logger.paths,
    cycleResults,
    stopReason,
  };
}
