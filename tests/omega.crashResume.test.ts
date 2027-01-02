import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";
import { branchExists, getCurrentBranch } from "../src/git.js";
import {
  getRunCheckpointPath,
  loadRunCheckpoint,
} from "../src/omega/checkpoint.js";
import { runOvernightShift } from "../src/omega/overnight.js";
import { resumeOmegaCrewShift } from "../src/omega/orchestrator.js";
import type { ScoutResult } from "../src/omega/scout.js";
import type { TirionRunResult } from "../src/types.js";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

const temporaryDirs: string[] = [];

function createTempRoot(): string {
  const root = createTempDir("sidecar-crash-");
  temporaryDirs.push(root);
  return root;
}

async function createTargetRepo(root: string): Promise<string> {
  const repoPath = join(root, "target-repo");
  writeRepoFile(
    repoPath,
    "package.json",
    JSON.stringify(
      {
        private: true,
        scripts: {
          typecheck: "node -e \"process.exit(0)\"",
          lint: "node -e \"process.exit(0)\"",
          test: "node -e \"process.exit(0)\"",
        },
      },
      null,
      2,
    ),
  );
  writeRepoFile(
    repoPath,
    "src/todo.ts",
    "// TODO: fix\nexport const value = 1;\n",
  );
  await execa("git", ["init", "-b", "main"], { cwd: repoPath });
  await execa("git", ["config", "user.email", "sidecar@example.com"], {
    cwd: repoPath,
  });
  await execa("git", ["config", "user.name", "Sidecar Test"], {
    cwd: repoPath,
  });
  await execa("git", ["add", "."], { cwd: repoPath });
  await execa("git", ["commit", "-m", "initial"], { cwd: repoPath });
  return repoPath;
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) {
      return;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }

  throw new Error(`Timed out waiting for ${label}`);
}

function fixtureScout(): ScoutResult {
  return {
    queue: [
      {
        id: "issue-todo",
        filePath: "src/todo.ts",
        line: 1,
        category: "slop",
        ruleId: "todo_fixme_stub",
        message: "TODO marker",
        status: "pending",
        source: "local",
        fingerprint: "fixture-todo-fingerprint",
      },
    ],
    baseline: {
      failingTests: [],
      slopFingerprints: ["fixture-todo-fingerprint"],
      typecheckDiagnostics: [],
      lintDiagnostics: [],
      capturedAt: new Date().toISOString(),
    },
    sonar: {
      configured: false,
      status: "NOT_CONFIGURED",
      passed: true,
      conditions: [],
      fetchedAt: new Date().toISOString(),
    },
    localIssueCount: 1,
    sonarIssueCount: 0,
  };
}

function fixtureMechanicResult(): TirionRunResult {
  return {
    workerMode: "api",
    status: "succeeded",
    command: "fixture-api-worker",
    exitCode: 0,
    durationMs: 1,
    timedOut: false,
    stdout: "fixed TODO marker",
    stderr: "",
    promptPreview: "fixture prompt",
  };
}

afterEach(() => {
  for (const directory of temporaryDirs.splice(0)) {
    cleanupTempDir(directory);
  }
});

describe("pull-the-plug crash and resume", () => {
  it(
    "kills mid-job and resumes at the exact next step with zero duplicate completed work",
    async () => {
      const root = createTempRoot();
      const repoPath = await createTargetRepo(root);
      const runsDir = join(root, "runs");
      const effectsPath = join(root, "effects.log");
      const fixturePath = join(
        process.cwd(),
        "tests",
        "fixtures",
        "crashResumeChild.ts",
      );
      const checkpointPath = getRunCheckpointPath(repoPath, "crash-run");
      const childStderr: string[] = [];
      const childStdout: string[] = [];
      let childExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
      const child = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          fixturePath,
          repoPath,
          runsDir,
          "crash-run",
          effectsPath,
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            SONAR_TOKEN: "",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      child.stdout?.on("data", (chunk: Buffer | string) => {
        childStdout.push(String(chunk));
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        childStderr.push(String(chunk));
      });
      child.once("exit", (code, signal) => {
        childExit = { code, signal };
      });

      try {
        try {
          await waitFor(
            () => {
              if (childExit !== undefined) {
                const checkpointState = existsSync(checkpointPath)
                  ? readFileSync(checkpointPath, "utf8").slice(0, 1500)
                  : "missing";
                const effectState = existsSync(effectsPath)
                  ? readFileSync(effectsPath, "utf8")
                  : "missing";
                throw new Error(
                  `child exited early code=${childExit.code ?? "null"} signal=${childExit.signal ?? "null"} stdout=${childStdout.join("")} stderr=${childStderr.join("")} effects=${effectState} checkpoint=${checkpointState}`,
                );
              }
              if (!existsSync(checkpointPath) || !existsSync(effectsPath)) {
                return false;
              }
              const checkpoint = JSON.parse(
                readFileSync(checkpointPath, "utf8"),
              ) as { currentStep?: string };
              return (
                checkpoint.currentStep === "oracles_verifying" &&
                readFileSync(effectsPath, "utf8").includes("hang")
              );
            },
            90_000,
            "the child to reach the post-mechanic checkpoint",
          );
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          throw new Error(
            `${message}; child stderr: ${childStderr.join("")}`,
            { cause: error },
          );
        }
      } finally {
        child.kill("SIGKILL");
      }

      await new Promise<void>((resolveExit, rejectExit) => {
        if (child.exitCode !== null) {
          resolveExit();
          return;
        }
        child.once("exit", () => resolveExit());
        child.once("error", rejectExit);
      });

      const beforeResumeEffects = readFileSync(effectsPath, "utf8")
        .split(/\r?\n/)
        .filter((line) => line.length > 0);
      expect(beforeResumeEffects).toEqual(["scout", "mechanic", "hang"]);

      const resumeEffects: string[] = [];
      const result = await resumeOmegaCrewShift({
        repoPath,
        runsDir,
        shiftId: "crash-run",
        worker: "api",
        scoutHandler: () => {
          resumeEffects.push("scout");
          return fixtureScout();
        },
        mechanicHandler: () => {
          resumeEffects.push("mechanic");
          return fixtureMechanicResult();
        },
        typecheckCommand: "node -e \"process.exit(0)\"",
        lintCommand: "node -e \"process.exit(0)\"",
        testCommand: "node -e \"process.exit(0)\"",
      });

      expect(resumeEffects).toEqual([]);
      expect(result.processedCount).toBe(1);
      expect(result.state.fixedBranches).toHaveLength(1);
      expect(result.state.fixedBranches[0]?.branch).toBe(
        "sidecar/issue-todo",
      );
      expect(await branchExists(repoPath, "sidecar/issue-todo")).toBe(true);
      expect(await getCurrentBranch(repoPath)).toBe("main");

      const afterResumeEffects = readFileSync(effectsPath, "utf8")
        .split(/\r?\n/)
        .filter((line) => line.length > 0);
      expect(afterResumeEffects).toEqual(["scout", "mechanic", "hang"]);

      const checkpoint = loadRunCheckpoint(repoPath, "crash-run");
      expect(checkpoint?.status).toBe("completed");
      expect(checkpoint?.crashRecovery).toHaveLength(1);
      expect(checkpoint?.crashRecovery[0]?.stoppedAt).toBeDefined();
      expect(checkpoint?.crashRecovery[0]?.resumedAt).toBeDefined();
      expect(checkpoint?.crashRecovery[0]?.step).toBe("oracles_verifying");
      expect(checkpoint?.crashRecovery[0]?.stepIndex).toBe(4);
      expect(checkpoint?.crashRecovery[0]?.totalSteps).toBe(8);

      for (const step of [
        "scouted",
        "branch_ready",
        "mechanic_fixing",
        "oracles_verifying",
        "sonarqube_gated",
        "committed",
        "reported",
      ] as const) {
        expect(
          checkpoint?.steps.filter(
            (record) =>
              record.step === step && record.status === "completed",
          ),
        ).toHaveLength(1);
      }

      const markdown = readFileSync(result.markdownPath, "utf8");
      const html = readFileSync(result.htmlPath, "utf8");
      const humanLog = readFileSync(result.state.logPaths?.human ?? "", "utf8");

      expect(markdown).toContain("Crash & Recovery Timeline");
      expect(markdown).toContain("STOPPED_AT");
      expect(markdown).toContain("RESUMED_AT");
      expect(markdown).toContain("step 4 of 8");
      expect(markdown).toContain("Proven Fixes");
      expect(markdown).toContain("Needs Human Attention");
      expect(html).toContain("Crash &amp; Recovery Timeline");
      expect(html).toContain("STOPPED_AT");
      expect(html).toContain("RESUMED_AT");
      expect(html).toContain('data-copy-target="agent-prompt"');
      expect(humanLog).toContain("STOPPED_AT");
      expect(humanLog).toContain("RESUMED_AT");
    },
    120_000,
  );

  it(
    "auto-resumes a killed overnight cycle on restart with zero duplicate work",
    async () => {
      const root = createTempRoot();
      const repoPath = await createTargetRepo(root);
      const runsDir = join(root, "runs");
      const effectsPath = join(root, "effects.log");
      const fixturePath = join(
        process.cwd(),
        "tests",
        "fixtures",
        "crashResumeChild.ts",
      );
      const runId = "overnight-crash-run";
      const checkpointPath = getRunCheckpointPath(repoPath, runId);
      const childStderr: string[] = [];
      let childExit:
        | { code: number | null; signal: NodeJS.Signals | null }
        | undefined;
      const child = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          fixturePath,
          repoPath,
          runsDir,
          runId,
          effectsPath,
        ],
        {
          cwd: process.cwd(),
          env: { ...process.env, SONAR_TOKEN: "" },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      child.stderr?.on("data", (chunk: Buffer | string) => {
        childStderr.push(String(chunk));
      });
      child.once("exit", (code, signal) => {
        childExit = { code, signal };
      });

      try {
        await waitFor(
          () => {
            if (childExit !== undefined) {
              throw new Error(
                `child exited early code=${childExit.code ?? "null"} signal=${childExit.signal ?? "null"} stderr=${childStderr.join("")}`,
              );
            }
            if (!existsSync(checkpointPath) || !existsSync(effectsPath)) {
              return false;
            }
            const checkpoint = JSON.parse(
              readFileSync(checkpointPath, "utf8"),
            ) as { currentStep?: string };
            return (
              checkpoint.currentStep === "oracles_verifying" &&
              readFileSync(effectsPath, "utf8").includes("hang")
            );
          },
          90_000,
          "the overnight child to reach the post-mechanic checkpoint",
        );
      } finally {
        child.kill("SIGKILL");
      }

      await new Promise<void>((resolveExit, rejectExit) => {
        if (child.exitCode !== null) {
          resolveExit();
          return;
        }
        child.once("exit", () => resolveExit());
        child.once("error", rejectExit);
      });
      expect(loadRunCheckpoint(repoPath, runId)?.status).not.toBe(
        "completed",
      );

      const resumeEffects: string[] = [];
      const result = await runOvernightShift({
        repoPath,
        runsDir,
        hours: 1,
        intervalMin: 0,
        maxCycles: 1,
        maxIssues: 1,
        sleep: () => Promise.resolve(),
        worker: "api",
        scoutHandler: () => {
          resumeEffects.push("scout");
          return fixtureScout();
        },
        mechanicHandler: () => {
          resumeEffects.push("mechanic");
          return fixtureMechanicResult();
        },
        typecheckCommand: "node -e \"process.exit(0)\"",
        lintCommand: "node -e \"process.exit(0)\"",
        testCommand: "node -e \"process.exit(0)\"",
      });

      expect(resumeEffects).toEqual([]);
      expect(result.cyclesRun).toBe(1);
      expect(result.cycleResults[0]?.processedCount).toBe(1);
      expect(result.state.fixedBranches).toHaveLength(1);
      expect(result.state.fixedBranches[0]?.branch).toBe(
        "sidecar/issue-todo",
      );
      expect(await branchExists(repoPath, "sidecar/issue-todo")).toBe(true);
      expect(await getCurrentBranch(repoPath)).toBe("main");
      expect(
        readFileSync(effectsPath, "utf8")
          .split(/\r?\n/)
          .filter((line) => line.length > 0),
      ).toEqual(["scout", "mechanic", "hang"]);

      const checkpoint = loadRunCheckpoint(repoPath, runId);
      expect(checkpoint?.status).toBe("completed");
      expect(checkpoint?.crashRecovery).toHaveLength(1);
      expect(checkpoint?.crashRecovery[0]?.stoppedAt).toBeDefined();
      expect(checkpoint?.crashRecovery[0]?.resumedAt).toBeDefined();
      const humanLog = readFileSync(result.logPaths.human, "utf8");
      expect(humanLog).toContain("OVERNIGHT_RESUMED");
      expect(humanLog).toContain("RESUMED_AT");
      const markdown = readFileSync(result.report.markdownPath, "utf8");
      expect(markdown).toContain("STOPPED_AT");
      expect(markdown).toContain("RESUMED_AT");
    },
    120_000,
  );
});
