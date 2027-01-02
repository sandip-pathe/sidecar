import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  createMemoryRecord,
} from "@future-agi/omega-memory";
import type {
  JsonObject,
  MemoryConnector,
  MemoryKind,
  MemoryRecord,
  MemorySearchResult,
  MemorySnapshotBundle,
} from "@future-agi/omega-memory";
import { redactValue } from "../redact.js";
import { lessonMatchesIssue, writeJsonAtomic } from "../state.js";
import {
  MemoryLessonSchema,
} from "../types.js";
import type {
  CrashRecoveryEntry,
  IssueItem,
  MemoryLesson,
  SonarQualityGate,
  StepName,
  StepStatus,
  TirionRunResult,
} from "../types.js";

export const SIDECAR_MEMORY_DIR = ".sidecar/memory";

// One repo-wide Omega memory file so lessons learned in earlier runs, cycles,
// or overnight shifts are recalled by later ones. Run records stay separated
// by their runId tag; only lessons are cross-run.
export const SIDECAR_MEMORY_FILE = "sidecar.json";

function toJsonObject(value: Record<string, unknown>): JsonObject {
  return JSON.parse(
    JSON.stringify(redactValue(value)),
  ) as JsonObject;
}

function serializeContent(value: unknown): string {
  return JSON.stringify(redactValue(value));
}

export interface QueueMemoryRecordInput {
  runId: string;
  queue: readonly IssueItem[];
  baselineFingerprintCount: number;
}

export interface StepMemoryRecordInput {
  runId: string;
  step: StepName;
  issueId?: string | undefined;
  status: StepStatus;
  evidence?: string | undefined;
}

export interface CrashMemoryRecordInput {
  runId: string;
  entry: CrashRecoveryEntry;
}

export interface SummaryMemoryRecordInput {
  runId: string;
  fixedCount: number;
  quarantinedCount: number;
  sonar: SonarQualityGate | undefined;
  tirionExecutions: readonly TirionRunResult[];
}

export interface LessonMemoryRecordInput {
  runId: string;
  issueId: string;
  lesson: MemoryLesson;
}

function parseLessonContent(content: string): MemoryLesson | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(content) as unknown;
  } catch {
    return undefined;
  }
  const parsed = MemoryLessonSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export class SidecarOmegaMemory {
  public readonly filePath: string;
  private readonly store: MemoryConnector;
  private readonly persistSnapshot: boolean;
  private ready: Promise<void> | undefined;

  public constructor(filePath: string) {
    this.filePath = filePath;
    mkdirSync(dirname(filePath), { recursive: true });
    this.persistSnapshot = process.platform === "win32";
    this.store = this.persistSnapshot
      ? new InMemoryMemoryStore({ readLog: false })
      : new FileMemoryStore(filePath, { readLog: false });
  }

  public async recordQueue(
    input: QueueMemoryRecordInput,
  ): Promise<MemoryRecord> {
    return this.put({
      kind: "working",
      content: serializeContent({
        runId: input.runId,
        queue: input.queue,
        baselineFingerprintCount: input.baselineFingerprintCount,
      }),
      tags: ["sidecar", "queue", input.runId],
      metadata: toJsonObject({
        runId: input.runId,
        queueCount: input.queue.length,
        baselineFingerprintCount: input.baselineFingerprintCount,
      }),
    });
  }

  public async recordStep(
    input: StepMemoryRecordInput,
  ): Promise<MemoryRecord> {
    return this.put({
      kind: "episodic",
      content: serializeContent({
        runId: input.runId,
        step: input.step,
        issueId: input.issueId ?? null,
        status: input.status,
        evidence: input.evidence ?? null,
      }),
      tags: [
        "sidecar",
        "step",
        input.runId,
        input.step,
        input.status,
      ],
      metadata: toJsonObject({
        runId: input.runId,
        step: input.step,
        status: input.status,
        issueId: input.issueId ?? null,
      }),
    });
  }

  public async recordCrash(
    input: CrashMemoryRecordInput,
  ): Promise<MemoryRecord> {
    return this.put({
      kind: "episodic",
      content: serializeContent({
        runId: input.runId,
        ...input.entry,
      }),
      tags: ["sidecar", "crash", input.runId],
      metadata: toJsonObject({
        runId: input.runId,
        step: input.entry.step,
        stepIndex: input.entry.stepIndex,
        totalSteps: input.entry.totalSteps,
      }),
    });
  }

  public async recordSummary(
    input: SummaryMemoryRecordInput,
  ): Promise<MemoryRecord> {
    return this.put({
      kind: "semantic",
      content: serializeContent({
        runId: input.runId,
        fixedCount: input.fixedCount,
        quarantinedCount: input.quarantinedCount,
        sonarStatus: input.sonar?.status ?? "NOT_CONFIGURED",
        sonarIssueDelta: input.sonar?.issueDelta ?? null,
        tirionExecutions: input.tirionExecutions.length,
      }),
      tags: ["sidecar", "summary", input.runId],
      metadata: toJsonObject({
        runId: input.runId,
        fixedCount: input.fixedCount,
        quarantinedCount: input.quarantinedCount,
        sonarStatus: input.sonar?.status ?? "NOT_CONFIGURED",
        sonarIssueDelta: input.sonar?.issueDelta ?? null,
        tirionExecutions: input.tirionExecutions.length,
      }),
    });
  }

  public async recall(
    runId: string,
    queryText: string,
    limit = 20,
  ): Promise<MemorySearchResult[]> {
    await this.ensureReady();
    return this.store.search({
      text: queryText,
      scopes: ["global"],
      tags: [runId],
      limit,
    });
  }

  public async recordLesson(
    input: LessonMemoryRecordInput,
  ): Promise<MemoryRecord> {
    const lesson = MemoryLessonSchema.parse(input.lesson);
    return this.put({
      kind: "semantic",
      content: serializeContent(lesson),
      tags: ["sidecar", "lesson", input.runId, input.issueId],
      metadata: toJsonObject({
        runId: input.runId,
        issueId: input.issueId,
        lessonId: lesson.id,
      }),
    });
  }

  public async recallLessons(
    issue: IssueItem,
    limit = 10,
  ): Promise<MemoryLesson[]> {
    await this.ensureReady();
    const records = await this.store.list("global");
    const lessons: MemoryLesson[] = [];

    for (const record of records) {
      if (!record.tags.includes("lesson")) {
        continue;
      }
      // A malformed or legacy record must never break a shift.
      const lesson = parseLessonContent(record.content);
      if (lesson !== undefined && lessonMatchesIssue(lesson, issue)) {
        lessons.push(lesson);
      }
    }

    return lessons.slice(0, limit);
  }

  public async list(): Promise<readonly MemoryRecord[]> {
    await this.ensureReady();
    return this.store.list("global");
  }

  private async put(input: {
    kind: MemoryKind;
    content: string;
    tags: string[];
    metadata: JsonObject;
  }): Promise<MemoryRecord> {
    await this.ensureReady();
    const record = await this.store.put(
      createMemoryRecord({
        scope: "global",
        kind: input.kind,
        content: input.content,
        tags: input.tags,
        importance: 1,
        metadata: input.metadata,
      }),
    );

    if (this.persistSnapshot) {
      const snapshot = await this.store.exportSnapshot({
        includeOperations: false,
      });
      writeJsonAtomic(this.filePath, snapshot);
    }

    return record;
  }

  private ensureReady(): Promise<void> {
    if (this.ready === undefined) {
      this.ready = this.restoreWindowsSnapshot();
    }

    return this.ready;
  }

  private async restoreWindowsSnapshot(): Promise<void> {
    if (!this.persistSnapshot || !existsSync(this.filePath)) {
      return;
    }

    try {
      const parsed = JSON.parse(
        readFileSync(this.filePath, "utf8"),
      ) as MemorySnapshotBundle;
      await this.store.restoreSnapshot(parsed);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to restore Omega memory snapshot at ${this.filePath}: ${message}`,
        { cause: error },
      );
    }
  }
}
