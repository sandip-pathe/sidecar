import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { writeJsonAtomic } from "../state.js";
import {
  RunCheckpointSchema,
  StepNameSchema,
} from "../types.js";
import type {
  CrashRecoveryEntry,
  IssueItem,
  IssueProgress,
  RunCheckpoint,
  SonarQualityGate,
  StepName,
  StepRecord,
  StepStatus,
  WorkerMode,
} from "../types.js";
import type { SidecarOmegaMemory } from "./memory.js";

export const SIDECAR_STATE_DIR = ".sidecar/state";
export const SIDECAR_GIT_EXCLUDES: readonly string[] = [
  `${SIDECAR_STATE_DIR}/`,
  ".sidecar/memory/",
  ".sidecar/logs/",
];

export const STEP_ORDER: readonly StepName[] = [
  "scouted",
  "branch_ready",
  "mechanic_fixing",
  "oracles_verifying",
  "sonarqube_gated",
  "committed",
  "quarantined",
  "reported",
];

export function stepProgress(step: StepName): {
  stepIndex: number;
  totalSteps: number;
} {
  const index = STEP_ORDER.indexOf(step);
  return {
    stepIndex: index >= 0 ? index + 1 : 1,
    totalSteps: STEP_ORDER.length,
  };
}

function getStateDir(repoPath: string): string {
  return join(repoPath, SIDECAR_STATE_DIR);
}

export function getRunCheckpointPath(repoPath: string, runId: string): string {
  return join(getStateDir(repoPath), `${runId}.json`);
}

function resolveGitDirectory(repoPath: string): string | null {
  const dotGitPath = join(repoPath, ".git");

  if (!existsSync(dotGitPath)) {
    return null;
  }

  const stats = statSync(dotGitPath);

  if (stats.isDirectory()) {
    return dotGitPath;
  }

  if (!stats.isFile()) {
    return null;
  }

  const content = readFileSync(dotGitPath, "utf8").trim();
  const prefix = "gitdir:";

  if (!content.toLowerCase().startsWith(prefix)) {
    return null;
  }

  const gitDir = content.slice(prefix.length).trim();
  return gitDir.length > 0 ? gitDir : null;
}

export function ensureGitExcluded(
  repoPath: string,
  patterns: readonly string[] = SIDECAR_GIT_EXCLUDES,
): void {
  const gitDirectory = resolveGitDirectory(repoPath);

  if (gitDirectory === null) {
    return;
  }

  const excludePath = join(gitDirectory, "info", "exclude");
  mkdirSync(dirname(excludePath), { recursive: true });
  const existing = existsSync(excludePath)
    ? readFileSync(excludePath, "utf8")
    : "";
  const existingLines = new Set(
    existing
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
  );
  const missing = patterns.filter((pattern) => !existingLines.has(pattern));

  if (missing.length === 0) {
    return;
  }

  const separator =
    existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
  writeFileSync(
    excludePath,
    `${existing}${separator}${missing.join("\n")}\n`,
    "utf8",
  );
}

export interface CreateRunCheckpointInput {
  runId: string;
  shiftId: string;
  repoPath: string;
  workerMode: WorkerMode;
  now?: string | undefined;
  logPaths?: { human: string; jsonl: string } | undefined;
}

export function createRunCheckpoint(
  input: CreateRunCheckpointInput,
): RunCheckpoint {
  const now = input.now ?? new Date().toISOString();

  return RunCheckpointSchema.parse({
    runId: input.runId,
    shiftId: input.shiftId,
    repoPath: input.repoPath,
    startedAt: now,
    updatedAt: now,
    status: "running",
    workerMode: input.workerMode,
    queue: [],
    currentStep: "scouted",
    steps: [],
    issueProgress: {},
    completedIssueIds: [],
    quarantinedIssueIds: [],
    crashRecovery: [],
    processedCount: 0,
    ...(input.logPaths === undefined ? {} : { logPaths: input.logPaths }),
  });
}

function loadRunCheckpointFile(
  checkpointPath: string,
): RunCheckpoint | null {
  if (!existsSync(checkpointPath)) {
    return null;
  }

  const parsed: unknown = JSON.parse(readFileSync(checkpointPath, "utf8"));
  return RunCheckpointSchema.parse(parsed);
}

export function loadRunCheckpoint(
  repoPath: string,
  runId: string,
): RunCheckpoint | null {
  return loadRunCheckpointFile(getRunCheckpointPath(repoPath, runId));
}

export function listRunCheckpoints(repoPath: string): RunCheckpoint[] {
  const stateDir = getStateDir(repoPath);

  if (!existsSync(stateDir)) {
    return [];
  }

  return readdirSync(stateDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => loadRunCheckpointFile(join(stateDir, name)))
    .filter((checkpoint): checkpoint is RunCheckpoint => checkpoint !== null)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

export function findLatestIncompleteCheckpoint(
  repoPath: string,
): RunCheckpoint | null {
  return (
    listRunCheckpoints(repoPath).find(
      (checkpoint) => checkpoint.status !== "completed",
    ) ?? null
  );
}

export function hasCompletedStep(
  checkpoint: RunCheckpoint,
  step: StepName,
  issueId?: string | undefined,
): boolean {
  return checkpoint.steps.some(
    (record) =>
      record.step === step &&
      record.status === "completed" &&
      (issueId === undefined || record.issueId === issueId),
  );
}

export function getIssueProgress(
  checkpoint: RunCheckpoint,
  issueId: string,
): IssueProgress | undefined {
  return checkpoint.issueProgress[issueId];
}

export function upsertIssueProgress(
  checkpoint: RunCheckpoint,
  issueId: string,
  patch: Partial<Omit<IssueProgress, "issueId">> & {
    status: IssueProgress["status"];
  },
  now: string = new Date().toISOString(),
): RunCheckpoint {
  const existing = checkpoint.issueProgress[issueId];
  const updated: IssueProgress = {
    issueId,
    updatedAt: now,
    ...(existing?.branch === undefined ? {} : { branch: existing.branch }),
    ...(existing?.tirion === undefined ? {} : { tirion: existing.tirion }),
    ...(existing?.diffStats === undefined
      ? {}
      : { diffStats: existing.diffStats }),
    ...(existing?.oracleResults === undefined
      ? {}
      : { oracleResults: existing.oracleResults }),
    ...(existing?.flakyTests === undefined
      ? {}
      : { flakyTests: existing.flakyTests }),
    ...(existing?.sonar === undefined ? {} : { sonar: existing.sonar }),
    ...(existing?.commitSha === undefined
      ? {}
      : { commitSha: existing.commitSha }),
    ...(existing?.quarantine === undefined
      ? {}
      : { quarantine: existing.quarantine }),
    ...patch,
  };

  return RunCheckpointSchema.parse({
    ...checkpoint,
    updatedAt: now,
    issueProgress: {
      ...checkpoint.issueProgress,
      [issueId]: updated,
    },
  });
}

export interface StepTransitionInput {
  step: StepName;
  status: StepStatus;
  issueId?: string | undefined;
  evidence?: string | undefined;
  nextStep?: StepName | undefined;
  currentIssueId?: string | undefined;
  now?: string | undefined;
}

export interface CheckpointStoreOptions {
  repoPath: string;
  runId: string;
  memory: SidecarOmegaMemory;
}

export class CheckpointStore {
  // Cookbook 39 pattern: write-through atomic checkpoints after every
  // transition so a killed process resumes from the last committed step.
  public readonly repoPath: string;
  public readonly runId: string;
  public readonly checkpointPath: string;
  public readonly memory: SidecarOmegaMemory;

  public constructor(options: CheckpointStoreOptions) {
    this.repoPath = options.repoPath;
    this.runId = options.runId;
    this.checkpointPath = getRunCheckpointPath(options.repoPath, options.runId);
    this.memory = options.memory;
  }

  public async initialize(
    checkpoint: RunCheckpoint,
  ): Promise<RunCheckpoint> {
    ensureGitExcluded(this.repoPath);
    return this.save(checkpoint);
  }

  public load(): RunCheckpoint | null {
    return loadRunCheckpointFile(this.checkpointPath);
  }

  public async save(checkpoint: RunCheckpoint): Promise<RunCheckpoint> {
    const parsed = RunCheckpointSchema.parse(checkpoint);
    writeJsonAtomic(this.checkpointPath, parsed);
    return parsed;
  }

  public async recordQueue(
    checkpoint: RunCheckpoint,
    queue: readonly IssueItem[],
    baselineFingerprintCount = 0,
  ): Promise<RunCheckpoint> {
    const updated = RunCheckpointSchema.parse({
      ...checkpoint,
      queue: [...queue],
      updatedAt: new Date().toISOString(),
    });
    await this.save(updated);
    await this.memory.recordQueue({
      runId: this.runId,
      queue,
      baselineFingerprintCount,
    });
    return updated;
  }

  public async recordStep(
    checkpoint: RunCheckpoint,
    input: StepTransitionInput,
  ): Promise<RunCheckpoint> {
    const now = input.now ?? new Date().toISOString();
    const record: StepRecord = {
      step: StepNameSchema.parse(input.step),
      status: input.status,
      ...(input.issueId === undefined ? {} : { issueId: input.issueId }),
      ...(input.status === "running" ? { startedAt: now } : {}),
      ...(input.status === "completed" || input.status === "failed"
        ? { completedAt: now }
        : {}),
      ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
    };
    const updated = RunCheckpointSchema.parse({
      ...checkpoint,
      updatedAt: now,
      currentStep: input.nextStep ?? input.step,
      ...(input.currentIssueId === undefined
        ? {}
        : { currentIssueId: input.currentIssueId }),
      steps: [...checkpoint.steps, record],
    });

    await this.save(updated);
    await this.memory.recordStep({
      runId: this.runId,
      step: input.step,
      issueId: input.issueId,
      status: input.status,
      evidence: input.evidence,
    });
    return updated;
  }

  public async recordSonar(
    checkpoint: RunCheckpoint,
    sonar: SonarQualityGate,
  ): Promise<RunCheckpoint> {
    const updated = RunCheckpointSchema.parse({
      ...checkpoint,
      sonar,
      updatedAt: new Date().toISOString(),
    });
    return this.save(updated);
  }

  public async markStopped(
    checkpoint: RunCheckpoint,
    reason?: string | undefined,
    now: string = new Date().toISOString(),
  ): Promise<{ checkpoint: RunCheckpoint; crash: CrashRecoveryEntry }> {
    const progress = stepProgress(checkpoint.currentStep);
    const crash: CrashRecoveryEntry = {
      stoppedAt: now,
      step: checkpoint.currentStep,
      stepIndex: progress.stepIndex,
      totalSteps: progress.totalSteps,
      ...(reason === undefined ? {} : { reason }),
    };
    const updated = RunCheckpointSchema.parse({
      ...checkpoint,
      status: "stopped",
      updatedAt: now,
      crashRecovery: [...checkpoint.crashRecovery, crash],
    });
    await this.save(updated);
    await this.memory.recordCrash({ runId: this.runId, entry: crash });
    return { checkpoint: updated, crash };
  }

  public async markResumed(
    checkpoint: RunCheckpoint,
    now: string = new Date().toISOString(),
  ): Promise<{ checkpoint: RunCheckpoint; crash: CrashRecoveryEntry }> {
    let existingIndex = -1;

    for (
      let index = checkpoint.crashRecovery.length - 1;
      index >= 0;
      index -= 1
    ) {
      const entry = checkpoint.crashRecovery[index];
      if (entry?.resumedAt === undefined) {
        existingIndex = index;
        break;
      }
    }

    let crash: CrashRecoveryEntry;
    let crashRecovery: CrashRecoveryEntry[];

    if (existingIndex >= 0) {
      const existing = checkpoint.crashRecovery[existingIndex];
      if (existing === undefined) {
        throw new Error("Crash recovery entry disappeared during resume");
      }
      crash = { ...existing, resumedAt: now };
      crashRecovery = checkpoint.crashRecovery.map((entry, index) =>
        index === existingIndex ? crash : entry,
      );
    } else {
      const progress = stepProgress(checkpoint.currentStep);
      crash = {
        stoppedAt: checkpoint.updatedAt,
        resumedAt: now,
        step: checkpoint.currentStep,
        stepIndex: progress.stepIndex,
        totalSteps: progress.totalSteps,
        reason: "process_terminated",
      };
      crashRecovery = [...checkpoint.crashRecovery, crash];
    }

    const updated = RunCheckpointSchema.parse({
      ...checkpoint,
      status: "running",
      updatedAt: now,
      crashRecovery,
    });
    await this.save(updated);
    await this.memory.recordCrash({ runId: this.runId, entry: crash });
    return { checkpoint: updated, crash };
  }
}
