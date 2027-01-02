import {
  existsSync,
  mkdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRunCheckpoint,
  getRunCheckpointPath,
} from "../src/omega/checkpoint.js";
import { runOvernightShift } from "../src/omega/overnight.js";
import { formatLogDate, RunLogger } from "../src/omega/logger.js";
import type { OmegaCrewRunResult } from "../src/omega/orchestrator.js";
import { findLatestShiftDir } from "../src/report/index.js";
import {
  buildMorningReportSummary,
  buildWebhookPayload,
  deliverMorningReportWebhook,
} from "../src/report/webhook.js";
import { createInitialShiftState } from "../src/state.js";
import type {
  OracleResult,
  ShiftState,
  TirionRunResult,
} from "../src/types.js";
import { cleanupTempDir, createTempDir } from "./helpers.js";

const temporaryDirs: string[] = [];

function noSleep(): Promise<void> {
  return Promise.resolve();
}

function createTempRoot(): string {
  const root = createTempDir("sidecar-overnight-");
  temporaryDirs.push(root);
  return root;
}

const passedOracle: OracleResult = {
  gate: "slop_detector",
  passed: true,
  status: "pass",
  durationMs: 1,
  summary: "No new slop findings",
};

const tirionResult: TirionRunResult = {
  workerMode: "tirion",
  status: "succeeded",
  command: "tirion",
  exitCode: 0,
  durationMs: 12,
  timedOut: false,
  stdout: "fixed",
  stderr: "",
  promptPreview: "prompt",
};

function cycleState(cycle: number): ShiftState {
  const state = createInitialShiftState({
    shiftId: `overnight-cycle-${cycle}`,
    repoPath: "D:/target",
    model: "tirion",
    now: `2026-12-22T0${cycle}:00:00.000Z`,
  });

  return {
    ...state,
    updatedAt: `2026-12-22T0${cycle}:30:00.000Z`,
    workerMode: "tirion",
    cyclesRun: 1,
    sonar: {
      configured: true,
      status: "OK",
      passed: true,
      projectKey: "sidecar-project",
      conditions: [],
      fetchedAt: `2026-12-22T0${cycle}:30:00.000Z`,
      initialOpenIssues: 5,
      finalOpenIssues: 3,
      issueDelta: -2,
    },
    fixedBranches: [
      {
        issueId: "issue-1",
        branch: "sidecar/issue-1",
        commitSha: "abc123",
        filesChanged: 1,
        costUsd: 0,
        latencyMs: 12,
        oracleResults: [passedOracle],
      },
    ],
    crashRecovery: [
      {
        stoppedAt: "2026-12-22T01:05:00.000Z",
        resumedAt: "2026-12-22T01:06:00.000Z",
        step: "mechanic_fixing",
        stepIndex: 3,
        totalSteps: 8,
      },
    ],
    flakyTests: ["tests/flaky.test.ts > flaky"],
    tirionExecutions: [tirionResult],
    needsYou: ["PR-ready: sidecar/issue-1 (commit abc123) for issue-1"],
  };
}

afterEach(() => {
  for (const directory of temporaryDirs.splice(0)) {
    cleanupTempDir(directory);
  }
});

describe("continuous overnight runner and Morning Report", () => {
  it("resumes an incomplete overnight checkpoint on restart and starts fresh after it completes", async () => {
    const root = createTempRoot();
    const repoPath = join(root, "repo");
    const runsDir = join(root, "runs");
    const stateDir = join(repoPath, ".sidecar", "state");
    mkdirSync(stateDir, { recursive: true });
    const overnightRunId = "overnight-2026-12-22-abc-c1";
    const overnightCheckpoint = createRunCheckpoint({
      runId: overnightRunId,
      shiftId: overnightRunId,
      repoPath,
      workerMode: "tirion",
      now: "2026-12-22T01:00:00.000Z",
    });
    writeFileSync(
      getRunCheckpointPath(repoPath, overnightRunId),
      JSON.stringify(overnightCheckpoint),
      "utf8",
    );
    // A newer, unrelated incomplete checkpoint must not be hijacked by night.
    const manualRunId = "sidecar-manual-run";
    writeFileSync(
      getRunCheckpointPath(repoPath, manualRunId),
      JSON.stringify(
        createRunCheckpoint({
          runId: manualRunId,
          shiftId: manualRunId,
          repoPath,
          workerMode: "tirion",
          now: "2026-12-22T02:00:00.000Z",
        }),
      ),
      "utf8",
    );
    const calls: { shiftId: string | undefined; resume: boolean | undefined }[] =
      [];

    const result = await runOvernightShift({
      repoPath,
      runsDir,
      hours: 1,
      intervalMin: 0,
      maxCycles: 2,
      sleep: noSleep,
      cycleRunner: async (cycleOptions): Promise<OmegaCrewRunResult> => {
        calls.push({
          shiftId: cycleOptions.shiftId,
          resume: cycleOptions.resume,
        });
        if (calls.length === 1) {
          writeFileSync(
            getRunCheckpointPath(repoPath, overnightRunId),
            JSON.stringify({ ...overnightCheckpoint, status: "completed" }),
            "utf8",
          );
        }
        const state = cycleState(calls.length);
        return {
          state,
          runDir: join(runsDir, cycleOptions.shiftId ?? "cycle"),
          processedCount: 1,
          markdownPath: join(runsDir, "cycle-report.md"),
          htmlPath: join(runsDir, "cycle-report.html"),
          checkpointPath: join(root, "cycle-checkpoint.json"),
          logPaths: cycleOptions.logger?.paths ?? { human: "", jsonl: "" },
        };
      },
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({ shiftId: overnightRunId, resume: true });
    expect(calls[1]?.resume).toBe(false);
    expect(calls[1]?.shiftId).not.toBe(overnightRunId);
    expect(calls[1]?.shiftId).toMatch(/^overnight-/);
    expect(readFileSync(result.logPaths.human, "utf8")).toContain(
      "OVERNIGHT_RESUMED",
    );
    expect(
      JSON.parse(
        readFileSync(getRunCheckpointPath(repoPath, manualRunId), "utf8"),
      ) as { status: string },
    ).toMatchObject({ status: "running" });
  });

  it("runs cycles, writes human + JSONL logs in runs/, and generates upgraded reports", async () => {
    const root = createTempRoot();
    const runsDir = join(root, "runs");
    const cycleShifts: string[] = [];
    const result = await runOvernightShift({
      repoPath: "D:/target",
      runsDir,
      hours: 1,
      intervalMin: 0,
      maxCycles: 2,
      sleep: noSleep,
      cycleRunner: async (cycleOptions): Promise<OmegaCrewRunResult> => {
        const cycleNumber = cycleShifts.length + 1;
        cycleShifts.push(cycleOptions.shiftId ?? "unknown");
        const state = cycleState(cycleNumber);
        const cycleDir = join(runsDir, cycleOptions.shiftId ?? "cycle");
        mkdirSync(cycleDir, { recursive: true });
        const cycleStatePath = join(cycleDir, "state.json");
        writeFileSync(cycleStatePath, "{}", "utf8");
        const past = new Date(Date.now() - 60_000);
        utimesSync(cycleStatePath, past, past);
        cycleOptions.logger?.handoffChain("issue-1");
        cycleOptions.logger?.tirionExecution("issue-1", tirionResult);
        if (state.sonar !== undefined) {
          cycleOptions.logger?.sonarGate(state.sonar, "issue-1");
        }
        return {
          state,
          runDir: join(runsDir, cycleOptions.shiftId ?? "cycle"),
          processedCount: 1,
          markdownPath: join(runsDir, "cycle-report.md"),
          htmlPath: join(runsDir, "cycle-report.html"),
          checkpointPath: join(root, "cycle-checkpoint.json"),
          logPaths: cycleOptions.logger?.paths ?? {
            human: "",
            jsonl: "",
          },
        };
      },
    });

    expect(result.cyclesRun).toBe(2);
    expect(formatLogDate(new Date("2026-12-22T10:00:00.000Z"))).toBe(
      "2026-12-22",
    );
    expect(cycleShifts).toHaveLength(2);
    expect(existsSync(result.logPaths.human)).toBe(true);
    expect(existsSync(result.logPaths.jsonl)).toBe(true);

    const humanLog = readFileSync(result.logPaths.human, "utf8");
    expect(humanLog).toContain("OVERNIGHT_STARTED");
    expect(humanLog).toContain("CYCLE_HEARTBEAT");
    expect(humanLog).toContain("Scout -> Mechanic -> Gatekeeper");
    expect(humanLog).toContain("TIRION issue=issue-1");
    expect(humanLog).toContain("SONAR_GATE issue=issue-1 status=OK");
    expect(humanLog).toContain("SHIFT_SUMMARY");

    const jsonlEvents = readFileSync(result.logPaths.jsonl, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { type: string });
    const eventTypes = new Set(jsonlEvents.map((event) => event.type));
    expect(eventTypes.has("overnight_started")).toBe(true);
    expect(eventTypes.has("agent_handoff_chain")).toBe(true);
    expect(eventTypes.has("tirion_execution")).toBe(true);
    expect(eventTypes.has("sonar_gate")).toBe(true);
    expect(eventTypes.has("cycle_heartbeat")).toBe(true);
    expect(eventTypes.has("shift_summary")).toBe(true);

    expect(existsSync(result.report.markdownPath)).toBe(true);
    expect(existsSync(result.report.htmlPath)).toBe(true);
    expect(existsSync(result.latestReport.markdownPath)).toBe(true);
    expect(existsSync(result.latestReport.htmlPath)).toBe(true);
    expect(existsSync(join(dirname(result.report.markdownPath), "state.json"))).toBe(
      true,
    );
    expect(findLatestShiftDir(runsDir)).toBe(dirname(result.report.markdownPath));
    const markdown = readFileSync(result.report.markdownPath, "utf8");
    const html = readFileSync(result.report.htmlPath, "utf8");
    expect(markdown).toContain("Cycles run: **2**");
    expect(markdown).toContain("SonarQube Quality Gate: **PASSED**");
    expect(markdown).toContain("Proven Fixes");
    expect(markdown).toContain("Flaky Tests Observed");
    expect(markdown).toContain("Crash & Recovery Timeline");
    expect(markdown).toContain("Needs Human Attention");
    expect(markdown).toContain("sidecar/issue-1");
    expect(markdown).not.toContain("PR-ready: sidecar/issue-1");
    expect(html).toContain("Proven Fixes");
    expect(html).toContain("Crash &amp; Recovery Timeline");
    expect(html).toContain("Needs Human Attention");
    expect(html).toContain('data-copy-target="agent-prompt"');
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
  });

  it("forwards live oracle gate results to overnight cycles", async () => {
    const root = createTempRoot();
    const runsDir = join(root, "runs");
    const seen: Array<[string, string]> = [];

    await runOvernightShift({
      repoPath: "D:/target",
      runsDir,
      hours: 1,
      intervalMin: 0,
      maxCycles: 1,
      sleep: noSleep,
      onGateResult: (issueId, result) => {
        seen.push([issueId, result.gate]);
      },
      cycleRunner: async (cycleOptions): Promise<OmegaCrewRunResult> => {
        expect(cycleOptions.onGateResult).toBeTypeOf("function");
        cycleOptions.onGateResult?.("issue-1", passedOracle);
        const state = cycleState(1);
        return {
          state,
          runDir: join(runsDir, cycleOptions.shiftId ?? "cycle"),
          processedCount: 1,
          markdownPath: join(runsDir, "cycle-report.md"),
          htmlPath: join(runsDir, "cycle-report.html"),
          checkpointPath: join(root, "cycle-checkpoint.json"),
          logPaths: cycleOptions.logger?.paths ?? {
            human: "",
            jsonl: "",
          },
        };
      },
    });

    expect(seen).toEqual([["issue-1", "slop_detector"]]);
  });

  it("echoes live log lines and stops cleanly when the shift signal aborts", async () => {
    const root = createTempRoot();
    const runsDir = join(root, "runs");
    const echoed: string[] = [];
    const controller = new AbortController();
    const logger = new RunLogger({
      runsDir,
      echo: (_level, message) => echoed.push(message),
    });

    const result = await runOvernightShift({
      repoPath: "D:/target",
      runsDir,
      hours: 1,
      intervalMin: 0,
      maxCycles: 3,
      sleep: noSleep,
      logger,
      signal: controller.signal,
      cycleRunner: async (): Promise<OmegaCrewRunResult> => {
        controller.abort();
        return {
          state: cycleState(1),
          runDir: join(runsDir, "cycle"),
          processedCount: 1,
          markdownPath: join(runsDir, "cycle-report.md"),
          htmlPath: join(runsDir, "cycle-report.html"),
          checkpointPath: join(root, "cycle-checkpoint.json"),
          logPaths: logger.paths,
        };
      },
    });

    expect(result.cyclesRun).toBe(1);
    expect(result.stopReason).toBe("signal_aborted");
    expect(echoed.some((line) => line.includes("OVERNIGHT_STARTED"))).toBe(true);
    expect(echoed.some((line) => line.includes("SHIFT_SUMMARY"))).toBe(true);
    expect(echoed.some((line) => line.includes("signal_aborted"))).toBe(true);
  });

  it("resumes the same overnight shift window after a stop between cycles", async () => {
    const root = createTempRoot();
    const repoPath = join(root, "repo");
    const runsDir = join(root, "runs");
    mkdirSync(repoPath, { recursive: true });
    const controller = new AbortController();
    const fixedNow = () => new Date("2026-12-23T10:00:00.000Z");
    const firstShiftIds: string[] = [];

    const first = await runOvernightShift({
      repoPath,
      runsDir,
      hours: 4,
      intervalMin: 0,
      maxCycles: 2,
      sleep: noSleep,
      now: fixedNow,
      signal: controller.signal,
      cycleRunner: async (cycleOptions): Promise<OmegaCrewRunResult> => {
        firstShiftIds.push(cycleOptions.shiftId ?? "unknown");
        controller.abort();
        return {
          state: cycleState(1),
          runDir: join(runsDir, cycleOptions.shiftId ?? "cycle"),
          processedCount: 1,
          markdownPath: join(runsDir, "cycle-report.md"),
          htmlPath: join(runsDir, "cycle-report.html"),
          checkpointPath: join(root, "cycle-checkpoint.json"),
          logPaths: cycleOptions.logger?.paths ?? { human: "", jsonl: "" },
        };
      },
    });
    expect(first.stopReason).toBe("signal_aborted");
    expect(firstShiftIds).toHaveLength(1);

    const resumedShiftIds: string[] = [];
    const second = await runOvernightShift({
      repoPath,
      runsDir,
      hours: 4,
      intervalMin: 0,
      maxCycles: 2,
      sleep: noSleep,
      now: fixedNow,
      cycleRunner: async (cycleOptions): Promise<OmegaCrewRunResult> => {
        resumedShiftIds.push(cycleOptions.shiftId ?? "unknown");
        return {
          state: cycleState(2),
          runDir: join(runsDir, cycleOptions.shiftId ?? "cycle"),
          processedCount: 1,
          markdownPath: join(runsDir, "cycle-report.md"),
          htmlPath: join(runsDir, "cycle-report.html"),
          checkpointPath: join(root, "cycle-checkpoint.json"),
          logPaths: cycleOptions.logger?.paths ?? { human: "", jsonl: "" },
        };
      },
    });

    expect(resumedShiftIds).toHaveLength(1);
    expect(resumedShiftIds[0]).toMatch(/-c2$/);
    expect(second.cyclesRun).toBe(2);
    expect(readFileSync(second.logPaths.human, "utf8")).toContain(
      "SHIFT_SESSION_RESUMED",
    );
  });
});

describe("Morning Report webhook delivery", () => {
  it("builds Discord and Slack payloads and posts a concise summary", async () => {
    const state = cycleState(1);
    const summary = buildMorningReportSummary(state);
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    const delivery = await deliverMorningReportWebhook({
      url: "https://discord.com/api/webhooks/123/token",
      state,
      fetchImpl,
    });

    expect(summary).toContain("SonarQube: PASSED (issue delta -2)");
    expect(buildWebhookPayload("https://discord.com/api/webhooks/1/x", "ok")).toEqual({
      content: "ok",
    });
    expect(buildWebhookPayload("https://hooks.slack.com/services/1/x", "ok")).toEqual({
      text: "ok",
    });
    expect(delivery.delivered).toBe(true);
    expect(delivery.payload).toEqual({ content: summary });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
