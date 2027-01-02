import { compareStrings } from "../compare.js";
import type { OracleResult, OracleStatus } from "../types.js";
import {
  DEFAULT_ORACLE_TIMEOUT_MS,
  detectPackageScript,
  runOracleCommand,
} from "./command.js";

const ANSI_ESCAPE = String.fromCharCode(27);
const ANSI_PATTERN = new RegExp(`${ANSI_ESCAPE}\\[[0-9;]*[A-Za-z]`, "g");

function stripAnsi(input: string): string {
  return input.replace(ANSI_PATTERN, "");
}

function normalizeTestId(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function parseFailingTestIds(output: string): string[] {
  const ids = new Set<string>();

  for (const rawLine of stripAnsi(output).split(/\r?\n/)) {
    const line = rawLine.trim();

    if (line.length === 0) {
      continue;
    }

    const failMatch = /^FAIL\s+(\S.*)$/.exec(line);

    if (failMatch?.[1] !== undefined) {
      ids.add(normalizeTestId(failMatch[1]));
      continue;
    }

    const jestMatch = /^●\s+(\S.*)$/u.exec(line);

    if (jestMatch?.[1] !== undefined) {
      ids.add(normalizeTestId(jestMatch[1]));
      continue;
    }

    const tapMatch = /^not ok\s+\d+\s+-\s+(\S.*)$/i.exec(line);

    if (tapMatch?.[1] !== undefined) {
      ids.add(normalizeTestId(tapMatch[1]));
    }
  }

  return Array.from(ids).sort(compareStrings);
}

export interface TestRunEvaluationInput {
  exitCode: number | null;
  timedOut: boolean;
  output: string;
  baselineFailingTests?: readonly string[] | undefined;
  targetTestIds?: readonly string[] | undefined;
}

export interface TestRunEvaluation {
  passed: boolean;
  status: OracleStatus;
  failingTests: string[];
  newFailures: string[];
  targetStillFailing: string[];
  summary: string;
  details?: string | undefined;
}

export function evaluateTestRun(
  input: TestRunEvaluationInput,
): TestRunEvaluation {
  const failingTests = parseFailingTestIds(input.output);

  if (input.timedOut) {
    return {
      passed: false,
      status: "timeout",
      failingTests,
      newFailures: [],
      targetStillFailing: [],
      summary: "Test command timed out",
    };
  }

  const baseline = new Set(
    (input.baselineFailingTests ?? []).map((id) => normalizeTestId(id)),
  );
  const newFailures = failingTests.filter((id) => !baseline.has(id));
  const targetIds = (input.targetTestIds ?? []).map((id) =>
    normalizeTestId(id),
  );
  const targetStillFailing = targetIds.filter((id) =>
    failingTests.includes(id),
  );

  if (input.exitCode !== 0 && failingTests.length === 0) {
    return {
      passed: false,
      status: "fail",
      failingTests,
      newFailures,
      targetStillFailing,
      summary: "Test command failed without parseable failing test IDs",
    };
  }

  if (newFailures.length > 0) {
    return {
      passed: false,
      status: "fail",
      failingTests,
      newFailures,
      targetStillFailing,
      summary: `${newFailures.length} new test failure(s) introduced`,
      details: `New failures:\n- ${newFailures.join("\n- ")}`,
    };
  }

  if (targetStillFailing.length > 0) {
    return {
      passed: false,
      status: "fail",
      failingTests,
      newFailures,
      targetStillFailing,
      summary: `Target test still failing: ${targetStillFailing.join(", ")}`,
      details: `Target failures:\n- ${targetStillFailing.join("\n- ")}`,
    };
  }

  const detailsParts: string[] = [];

  if (failingTests.length > 0) {
    detailsParts.push(
      `Baseline failures still present (allowed):\n- ${failingTests.join("\n- ")}`,
    );
  }

  const details = detailsParts.join("\n\n");

  return {
    passed: true,
    status: "pass",
    failingTests,
    newFailures,
    targetStillFailing,
    summary:
      failingTests.length === 0
        ? "Tests passed"
        : "No new test failures; baseline failures unchanged",
    ...(details.length > 0 ? { details } : {}),
  };
}

export interface SnapshotFailingTestsOptions {
  overrideCommand?: string | undefined;
  timeoutMs?: number | undefined;
}

export interface TestBaselineSnapshot {
  status: OracleStatus;
  failingTests: string[];
  command?: string | undefined;
  exitCode?: number | null | undefined;
  durationMs: number;
}

export async function snapshotFailingTests(
  repoPath: string,
  options: SnapshotFailingTestsOptions = {},
): Promise<TestBaselineSnapshot> {
  const startedAt = Date.now();
  const overrideCommand = options.overrideCommand?.trim();
  const detected =
    overrideCommand !== undefined && overrideCommand.length > 0
      ? { command: overrideCommand }
      : detectPackageScript(repoPath, ["test", "test:unit"]);

  if (detected === null) {
    return {
      status: "skipped_no_runner",
      failingTests: [],
      durationMs: Date.now() - startedAt,
    };
  }

  const run = await runOracleCommand(repoPath, detected.command, {
    timeoutMs: options.timeoutMs,
  });

  if (run.timedOut) {
    return {
      status: "timeout",
      failingTests: parseFailingTestIds(run.output),
      command: run.command,
      exitCode: run.exitCode,
      durationMs: run.durationMs,
    };
  }

  if (run.exitCode === 0) {
    return {
      status: "pass",
      failingTests: [],
      command: run.command,
      exitCode: run.exitCode,
      durationMs: run.durationMs,
    };
  }

  const failingTests = parseFailingTestIds(run.output);

  return {
    status: failingTests.length > 0 ? "fail" : "error",
    failingTests,
    command: run.command,
    exitCode: run.exitCode,
    durationMs: run.durationMs,
  };
}

export interface TestsOracleOptions {
  overrideCommand?: string | undefined;
  timeoutMs?: number | undefined;
  baselineFailingTests?: readonly string[] | undefined;
  targetTestIds?: readonly string[] | undefined;
}

export async function runTestsOracle(
  repoPath: string,
  options: TestsOracleOptions = {},
): Promise<OracleResult> {
  const startedAt = Date.now();
  const overrideCommand = options.overrideCommand?.trim();
  const detected =
    overrideCommand !== undefined && overrideCommand.length > 0
      ? { command: overrideCommand }
      : detectPackageScript(repoPath, ["test", "test:unit"]);

  if (detected === null) {
    return {
      gate: "tests",
      passed: false,
      status: "skipped_no_runner",
      durationMs: Date.now() - startedAt,
      summary:
        "No test script found in package.json and no override was provided",
    };
  }

  const run = await runOracleCommand(repoPath, detected.command, {
    timeoutMs: options.timeoutMs,
  });
  const evaluation = evaluateTestRun({
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    output: run.output,
    baselineFailingTests: options.baselineFailingTests,
    targetTestIds: options.targetTestIds,
  });

  const timeoutMs = options.timeoutMs ?? DEFAULT_ORACLE_TIMEOUT_MS;
  const summary = run.timedOut
    ? `tests timed out after ${timeoutMs}ms`
    : evaluation.summary;
  const detailsParts: string[] = [];

  if (evaluation.details !== undefined) {
    detailsParts.push(evaluation.details);
  }

  const outputTail = run.output.trim().slice(0, 2000);

  if (outputTail.length > 0) {
    detailsParts.push(outputTail);
  }

  const details = detailsParts.join("\n\n");

  return {
    gate: "tests",
    passed: evaluation.passed,
    status: evaluation.status,
    durationMs: run.durationMs,
    summary,
    command: run.command,
    exitCode: run.exitCode,
    ...(details.length > 0 ? { details } : {}),
  };
}
