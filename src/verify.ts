import { resolve } from "node:path";
import { execa } from "execa";
import { getDiffStats } from "./git.js";
import {
  runBlastRadiusOracle,
  runLintOracle,
  runSlopDetectorOracle,
  runTestsOracle,
  runTypecheckOracle,
} from "./oracles/index.js";
import type { DiffStats, OracleResult, SlopFinding } from "./types.js";

export interface VerifyOptions {
  repoPath: string;
  baseRef?: string | undefined;
  testCommand?: string | undefined;
  typecheckCommand?: string | undefined;
  lintCommand?: string | undefined;
  timeoutMs?: number | undefined;
}

export type VerifyStatus = "verified" | "blocked" | "infra_error";

export interface VerifyResult {
  verified: boolean;
  exitCode: 0 | 1 | 2;
  status: VerifyStatus;
  repoPath: string;
  baseRef: string;
  changedFiles: string[];
  diffStats: DiffStats;
  oracles: OracleResult[];
  slopFindings: SlopFinding[];
  summary: {
    total: number;
    passed: number;
    failed: number;
  };
  error?: string | undefined;
}

const EMPTY_DIFF_STATS: DiffStats = {
  filesChanged: 0,
  linesAdded: 0,
  linesDeleted: 0,
  files: [],
};

async function gitRefExists(repoPath: string, ref: string): Promise<boolean> {
  const result = await execa(
    "git",
    ["rev-parse", "--verify", "--quiet", ref],
    {
      cwd: repoPath,
      reject: false,
    },
  );

  return result.exitCode === 0;
}

export async function resolveVerifyBaseRef(
  repoPath: string,
  override?: string | undefined,
): Promise<string> {
  const requested = override?.trim();

  if (requested !== undefined && requested.length > 0) {
    return requested;
  }

  for (const candidate of ["origin/main", "main", "HEAD"]) {
    if (await gitRefExists(repoPath, candidate)) {
      return candidate;
    }
  }

  return "HEAD";
}

function infraErrorResult(
  repoPath: string,
  baseRef: string,
  error: unknown,
): VerifyResult {
  const message = error instanceof Error ? error.message : String(error);

  return {
    verified: false,
    exitCode: 2,
    status: "infra_error",
    repoPath,
    baseRef,
    changedFiles: [],
    diffStats: EMPTY_DIFF_STATS,
    oracles: [],
    slopFindings: [],
    summary: { total: 0, passed: 0, failed: 0 },
    error: message,
  };
}

export async function runVerify(options: VerifyOptions): Promise<VerifyResult> {
  const repoPath = resolve(options.repoPath);
  let baseRef = options.baseRef?.trim() ?? "";

  try {
    if (baseRef.length === 0) {
      baseRef = await resolveVerifyBaseRef(repoPath);
    }

    const diffStats = await getDiffStats(repoPath, baseRef);
    const changedFiles = diffStats.files.map((file) => file.path);
    const [blastRadius, lint, typecheck, tests] = await Promise.all([
      runBlastRadiusOracle(repoPath, { baseRef }),
      runLintOracle(repoPath, {
        overrideCommand: options.lintCommand,
        timeoutMs: options.timeoutMs,
      }),
      runTypecheckOracle(repoPath, {
        overrideCommand: options.typecheckCommand,
        timeoutMs: options.timeoutMs,
      }),
      runTestsOracle(repoPath, {
        overrideCommand: options.testCommand,
        timeoutMs: options.timeoutMs,
      }),
    ]);
    const slopDetector = runSlopDetectorOracle({
      repoPath,
      changedFiles,
    });
    const oracles: OracleResult[] = [
      blastRadius,
      lint,
      typecheck,
      tests,
      slopDetector,
    ];
    const slopFindings = (slopDetector.slopFindings ?? []).filter(
      (finding) => !finding.baseline,
    );
    const infraStatuses = new Set(["error", "skipped_no_runner", "timeout"]);
    const hasInfraError = oracles.some((oracle) =>
      infraStatuses.has(oracle.status),
    );
    const failed = oracles.filter((oracle) => !oracle.passed).length;
    const passed = oracles.length - failed;
    const exitCode: 0 | 1 | 2 = hasInfraError ? 2 : failed > 0 ? 1 : 0;
    const status: VerifyStatus =
      exitCode === 2
        ? "infra_error"
        : exitCode === 1
          ? "blocked"
          : "verified";

    return {
      verified: exitCode === 0,
      exitCode,
      status,
      repoPath,
      baseRef,
      changedFiles,
      diffStats,
      oracles,
      slopFindings,
      summary: {
        total: oracles.length,
        passed,
        failed,
      },
    };
  } catch (error) {
    return infraErrorResult(repoPath, baseRef, error);
  }
}
