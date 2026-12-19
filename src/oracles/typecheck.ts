import type { OracleResult } from "../types.js";
import { runPackageScriptOracle } from "./command.js";

export interface TypecheckOracleOptions {
  overrideCommand?: string | undefined;
  timeoutMs?: number | undefined;
}

export async function runTypecheckOracle(
  repoPath: string,
  options: TypecheckOracleOptions = {},
): Promise<OracleResult> {
  return runPackageScriptOracle({
    gate: "typecheck",
    repoPath,
    scriptCandidates: ["typecheck", "type-check", "check:types", "tsc"],
    overrideCommand: options.overrideCommand,
    timeoutMs: options.timeoutMs,
    missingRunnerSummary:
      "No typecheck script found in package.json and no override was provided",
  });
}
