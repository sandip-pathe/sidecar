import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runOmegaCrewShift } from "../../src/omega/orchestrator.js";
import type { ScoutResult } from "../../src/omega/scout.js";
import type {
  RunCheckpoint,
  StepName,
  TirionRunResult,
} from "../../src/types.js";

const [repoPath, runsDir, shiftId, effectsPath] = process.argv.slice(2);

if (
  repoPath === undefined ||
  runsDir === undefined ||
  shiftId === undefined ||
  effectsPath === undefined
) {
  throw new Error(
    "Usage: crashResumeChild.ts <repoPath> <runsDir> <shiftId> <effectsPath>",
  );
}

const effectsFile = effectsPath;

function appendEffect(value: string): void {
  appendFileSync(effectsFile, `${value}\n`, "utf8");
}

const scoutHandler = (): ScoutResult => {
  appendEffect("scout");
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
};

const mechanicHandler = async ({
  repoPath: targetRepo,
  issue,
}: {
  repoPath: string;
  issue: { filePath: string };
}): Promise<TirionRunResult> => {
  appendEffect("mechanic");
  writeFileSync(
    join(targetRepo, issue.filePath),
    "export const value = 1;\n",
    "utf8",
  );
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
};

const onStepTransition = async (
  _checkpoint: RunCheckpoint,
  step: StepName,
): Promise<void> => {
  if (step === "oracles_verifying") {
    appendEffect("hang");
    await new Promise<void>(() => {
      setInterval(() => undefined, 1_000);
    });
  }
};

await runOmegaCrewShift({
  repoPath,
  runsDir,
  shiftId,
  worker: "api",
  maxIssues: 1,
  scoutHandler,
  mechanicHandler,
  onStepTransition,
  typecheckCommand: "node -e \"process.exit(0)\"",
  lintCommand: "node -e \"process.exit(0)\"",
  testCommand: "node -e \"process.exit(0)\"",
});
