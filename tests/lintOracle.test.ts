import { afterEach, describe, expect, it } from "vitest";
import { runLintOracle } from "../src/oracles/lint.js";
import { cleanupTempDir, createTempRepo } from "./helpers.js";

const temporaryRepos: string[] = [];

function createRepo(files: Record<string, string>): string {
  const repoPath = createTempRepo("sidecar-lint-oracle-", files);
  temporaryRepos.push(repoPath);
  return repoPath;
}

afterEach(() => {
  for (const repoPath of temporaryRepos.splice(0)) {
    cleanupTempDir(repoPath);
  }
});

describe("lint oracle", () => {
  it("detects the lint script and reports a passing gate", async () => {
    const repoPath = createRepo({
      "package.json": JSON.stringify({ scripts: { lint: "node lint.mjs" } }),
      "lint.mjs": "console.log('lint clean');\n",
    });
    const result = await runLintOracle(repoPath);
    expect(result.gate).toBe("lint");
    expect(result.passed).toBe(true);
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("lint passed");
  });

  it("falls back to later script candidates and reports failures", async () => {
    const repoPath = createRepo({
      "package.json": JSON.stringify({
        scripts: { "check:lint": "node lint.mjs" },
      }),
      "lint.mjs": "console.error('lint failure');\nprocess.exit(1);\n",
    });
    const result = await runLintOracle(repoPath);
    expect(result.passed).toBe(false);
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("lint failed with exit code 1");
    expect(result.details).toContain("lint failure");
  });

  it("returns skipped_no_runner when no lint script exists", async () => {
    const repoPath = createRepo({
      "package.json": JSON.stringify({ scripts: { build: "node build.mjs" } }),
    });
    const result = await runLintOracle(repoPath);
    expect(result.gate).toBe("lint");
    expect(result.status).toBe("skipped_no_runner");
    expect(result.summary).toBe(
      "No lint script found in package.json and no override was provided",
    );
  });
});
