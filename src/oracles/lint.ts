import type { OracleResult } from "../types.js";
import { runPackageScriptOracle } from "./command.js";

export interface LintOracleOptions {
  overrideCommand?: string | undefined;
  timeoutMs?: number | undefined;
}

export async function runLintOracle(
  repoPath: string,
  options: LintOracleOptions = {},
): Promise<OracleResult> {
  return runPackageScriptOracle({
    gate: "lint",
    repoPath,
    scriptCandidates: ["lint", "eslint", "check:lint"],
    overrideCommand: options.overrideCommand,
    timeoutMs: options.timeoutMs,
    missingRunnerSummary:
      "No lint script found in package.json and no override was provided",
  });
}
