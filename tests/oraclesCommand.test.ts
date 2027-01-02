import { afterEach, describe, expect, it } from "vitest";
import {
  detectPackageScript, killProcessTree, parseCommandLine,
  readPackageJson, runOracleCommand, runPackageScriptOracle,
} from "../src/oracles/command.js";
import { cleanupTempDir, createTempRepo } from "./helpers.js";

const temporaryDirs: string[] = [];

afterEach(() => {
  for (const repoDir of temporaryDirs.splice(0)) {
    cleanupTempDir(repoDir);
  }
});

describe("oracles/command", () => {
  it("parses commands, reads scripts, and detects candidates", () => {
    expect(parseCommandLine('node -e "console.log(1)"')).toEqual({
      command: "node",
      args: ["-e", "console.log(1)"],
    });
    const repoDir = createTempRepo("sidecar-oracles-command-", {
      "package.json": JSON.stringify({ scripts: { lint: "node --version" } }),
    });
    temporaryDirs.push(repoDir);
    expect(readPackageJson(repoDir)).toEqual({ scripts: { lint: "node --version" } });
    expect(detectPackageScript(repoDir, ["absent", "lint"])).toEqual({
      scriptName: "lint",
      command: "npm run lint",
    });
  });

  it("runs the oracle flow and ignores unsignalable pids", async () => {
    expect(() => { killProcessTree(0); killProcessTree(-1); }).not.toThrow();
    const repoDir = createTempRepo("sidecar-oracles-command-", {
      "package.json": JSON.stringify({ scripts: { ok: "node --version" } }),
    });
    temporaryDirs.push(repoDir);
    const result = await runPackageScriptOracle({
      gate: "lint",
      repoPath: repoDir,
      scriptCandidates: ["ok"],
      missingRunnerSummary: "no runner script",
    });
    expect(result.passed).toBe(true);
    expect((await runOracleCommand(repoDir, "node --version")).exitCode).toBe(0);
  });
});
