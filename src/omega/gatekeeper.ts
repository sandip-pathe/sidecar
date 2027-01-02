import {
  detectPackageScript,
  readPackageJson,
  runOracleCommand,
} from "../oracles/command.js";
import {
  runBlastRadiusOracle,
  runLintOracle,
  runSlopDetectorOracle,
  runTestsOracle,
  runTypecheckOracle,
} from "../oracles/index.js";
import { parseFailingTestIds } from "../oracles/tests.js";
import { buildTestRerunCommand } from "../ciFixer.js";
import {
  applyDiagnosticBaseline,
  targetResolved,
  targetUnresolvedResult,
} from "../oracleEvaluation.js";
import { redactSecrets, redactValue } from "../redact.js";
import {
  notConfiguredQualityGate,
  type SonarQubeCloudClient,
} from "../sonar.js";
import type {
  BaselineSnapshot,
  DiffStats,
  GateName,
  IssueItem,
  OracleResult,
  SonarQualityGate,
} from "../types.js";

export interface TestsFlakeFilterResult {
  result: OracleResult;
  flakyTests: string[];
}

export interface TestsFlakeFilterOptions {
  repoPath: string;
  baselineFailingTests?: readonly string[] | undefined;
  targetTestIds?: readonly string[] | undefined;
  overrideCommand?: string | undefined;
  timeoutMs?: number | undefined;
}

export interface GatekeeperOracleOptions {
  repoPath: string;
  issue: IssueItem;
  baseline: BaselineSnapshot;
  baseRef: string;
  diffStats: DiffStats;
  typecheckCommand?: string | undefined;
  lintCommand?: string | undefined;
  testCommand?: string | undefined;
  timeoutMs?: number | undefined;
  maxFilesChanged?: number | undefined;
  maxLinesChanged?: number | undefined;
  onGateResult?:
    | ((issueId: string, result: OracleResult) => void)
    | undefined;
  oracleRunner?:
    | (() => Promise<OracleResult[]>)
    | undefined;
}

export interface GatekeeperOracleEvaluation {
  oracleResults: OracleResult[];
  flakyTests: string[];
}

export interface GatekeeperEvaluation {
  passed: boolean;
  oracleResults: OracleResult[];
  flakyTests: string[];
  sonar: SonarQualityGate;
  failedGates: GateName[];
  evidence: string;
}

function parseFailureBullets(details: string | undefined): string[] {
  if (details === undefined || details.length === 0) {
    return [];
  }

  const failures: string[] = [];
  let collecting = false;

  for (const rawLine of details.split(/\r?\n/)) {
    const line = rawLine.trim();

    if (
      line.startsWith("New failures:") ||
      line.startsWith("Target failures:")
    ) {
      collecting = true;
      continue;
    }

    if (collecting && line.startsWith("- ")) {
      const value = line.slice(2).trim();
      if (value.length > 0) {
        failures.push(value);
      }
      continue;
    }

    if (collecting && line.length > 0) {
      collecting = false;
    }
  }

  return failures;
}

function detectTestInvocation(
  repoPath: string,
  overrideCommand?: string | undefined,
): { command: string; script: string } | null {
  const trimmedOverride = overrideCommand?.trim();

  if (trimmedOverride !== undefined && trimmedOverride.length > 0) {
    const packageJson = readPackageJson(repoPath);
    const script =
      packageJson?.scripts?.test ??
      packageJson?.scripts?.["test:unit"] ??
      trimmedOverride;
    return { command: trimmedOverride, script };
  }

  const detected = detectPackageScript(repoPath, ["test", "test:unit"]);

  if (detected === null) {
    return null;
  }

  const packageJson = readPackageJson(repoPath);
  const script =
    packageJson?.scripts?.[detected.scriptName] ?? detected.command;
  return { command: detected.command, script };
}

export async function runTestsWithFlakeFilter(
  options: TestsFlakeFilterOptions,
): Promise<TestsFlakeFilterResult> {
  const result = await runTestsOracle(options.repoPath, {
    overrideCommand: options.overrideCommand,
    timeoutMs: options.timeoutMs,
    baselineFailingTests: options.baselineFailingTests,
    targetTestIds: options.targetTestIds,
  });

  if (result.passed || result.status !== "fail") {
    return { result, flakyTests: [] };
  }

  const failingIds = Array.from(
    new Set([
      ...parseFailingTestIds(result.details ?? ""),
      ...parseFailureBullets(result.details),
      ...(options.targetTestIds ?? []),
    ]),
  );

  if (failingIds.length === 0) {
    return { result, flakyTests: [] };
  }

  const invocation = detectTestInvocation(
    options.repoPath,
    options.overrideCommand,
  );

  if (invocation === null) {
    return { result, flakyTests: [] };
  }

  const rerunEvidence: string[] = [];

  for (const testId of failingIds.slice(0, 5)) {
    const rerunCommand = buildTestRerunCommand(invocation.script, testId);
    const rerun = await runOracleCommand(options.repoPath, rerunCommand, {
      timeoutMs: options.timeoutMs,
    });
    rerunEvidence.push(
      `${testId}: ${rerun.status} (exit ${rerun.exitCode ?? "null"})`,
    );

    if (rerun.status !== "pass") {
      const originalDetails = result.details ?? "";
      const details = [
        originalDetails,
        "Flake-filter rerun still failing:",
        ...rerunEvidence,
      ]
        .filter((part) => part.trim().length > 0)
        .join("\n");
      return {
        result: { ...result, details },
        flakyTests: [],
      };
    }
  }

  return {
    result: {
      ...result,
      passed: true,
      status: "pass",
      summary: `Flaky test(s) passed on rerun: ${failingIds.slice(0, 5).join(", ")}`,
      details: ["Flaky tests passed on rerun:", ...rerunEvidence].join("\n"),
    },
    flakyTests: failingIds.slice(0, 5),
  };
}

async function defaultOracleRunner(
  options: GatekeeperOracleOptions,
): Promise<GatekeeperOracleEvaluation> {
  const changedFiles = options.diffStats.files.map((file) => file.path);
  const results: OracleResult[] = [];
  const maxFilesChanged =
    options.maxFilesChanged ??
    Number.parseInt(process.env.SIDECAR_MAX_FILES_CHANGED ?? "", 10);
  const maxLinesChanged =
    options.maxLinesChanged ??
    Number.parseInt(process.env.SIDECAR_MAX_LINES_CHANGED ?? "", 10);
  const blast = await runBlastRadiusOracle(options.repoPath, {
    baseRef: options.baseRef,
    ...(Number.isFinite(maxFilesChanged) ? { maxFilesChanged } : {}),
    ...(Number.isFinite(maxLinesChanged) ? { maxLinesChanged } : {}),
  });
  results.push(blast);

  const lint = applyDiagnosticBaseline(
    "lint",
    await runLintOracle(options.repoPath, {
      overrideCommand: options.lintCommand,
      timeoutMs: options.timeoutMs,
    }),
    options.baseline.lintDiagnostics,
    options.issue,
    options.repoPath,
  );
  results.push(lint);

  const typecheck = applyDiagnosticBaseline(
    "typecheck",
    await runTypecheckOracle(options.repoPath, {
      overrideCommand: options.typecheckCommand,
      timeoutMs: options.timeoutMs,
    }),
    options.baseline.typecheckDiagnostics,
    options.issue,
    options.repoPath,
  );
  results.push(typecheck);

  const tests = await runTestsWithFlakeFilter({
    repoPath: options.repoPath,
    baselineFailingTests: options.baseline.failingTests,
    targetTestIds:
      options.issue.category === "test"
        ? [options.issue.message]
        : undefined,
    overrideCommand: options.testCommand,
    timeoutMs: options.timeoutMs,
  });
  results.push(tests.result);

  const slop = runSlopDetectorOracle({
    repoPath: options.repoPath,
    changedFiles,
    baselineFingerprints: options.baseline.slopFingerprints,
  });
  results.push(slop);

  if (!targetResolved(options.issue, slop.slopFindings ?? [])) {
    results.push(targetUnresolvedResult(options.issue));
  }

  return {
    oracleResults: results,
    flakyTests: tests.flakyTests,
  };
}

export async function runGatekeeperOracles(
  options: GatekeeperOracleOptions,
): Promise<GatekeeperOracleEvaluation> {
  const evaluation =
    options.oracleRunner === undefined
      ? await defaultOracleRunner(options)
      : {
          oracleResults: await options.oracleRunner(),
          flakyTests: [],
        };

  for (const result of evaluation.oracleResults) {
    options.onGateResult?.(options.issue.id, result);
  }

  return evaluation;
}

export async function runSonarGate(
  client?: SonarQubeCloudClient | undefined,
  now: string = new Date().toISOString(),
): Promise<SonarQualityGate> {
  if (client === undefined || !client.isConfigured()) {
    return notConfiguredQualityGate(now, client?.config.projectKey);
  }

  try {
    return await client.fetchQualityGateStatus({ now });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      configured: true,
      status: "UNAVAILABLE",
      passed: false,
      ...(client.config.projectKey === undefined
        ? {}
        : { projectKey: client.config.projectKey }),
      conditions: [],
      fetchedAt: now,
      error: redactSecrets(message),
    };
  }
}

function failedGatesFor(
  oracleResults: readonly OracleResult[],
  sonar: SonarQualityGate,
): GateName[] {
  const gates = new Set<GateName>();

  for (const result of oracleResults) {
    if (!result.passed) {
      gates.add(result.gate);
    }
  }

  if (sonar.configured && !sonar.passed) {
    gates.add("sonarqube");
  }

  return Array.from(gates);
}

function buildGatekeeperEvidence(input: {
  oracleResults: readonly OracleResult[];
  sonar: SonarQualityGate;
  flakyTests: readonly string[];
}): string {
  return JSON.stringify(
    redactValue({
      oracles: input.oracleResults.map((result) => ({
        gate: result.gate,
        passed: result.passed,
        status: result.status,
        summary: result.summary,
        details: result.details ?? "",
      })),
      sonar: input.sonar,
      flakyTests: input.flakyTests,
    }),
    null,
    2,
  );
}

export function evaluateGatekeeper(
  oracleResults: readonly OracleResult[],
  flakyTests: readonly string[],
  sonar: SonarQualityGate,
): GatekeeperEvaluation {
  const failedGates = failedGatesFor(oracleResults, sonar);

  return {
    passed: failedGates.length === 0,
    oracleResults: [...oracleResults],
    flakyTests: [...flakyTests],
    sonar,
    failedGates,
    evidence: buildGatekeeperEvidence({ oracleResults, sonar, flakyTests }),
  };
}
