import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateTestRun,
  parseFailingTestIds,
  runTestsOracle,
  snapshotFailingTests,
} from "../src/oracles/tests.js";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

const temporaryRepos: string[] = [];

function createRepo(files: Record<string, string>): string {
  const repoPath = createTempDir("sidecar-tests-oracle-");
  temporaryRepos.push(repoPath);

  for (const [relativePath, content] of Object.entries(files)) {
    writeRepoFile(repoPath, relativePath, content);
  }

  return repoPath;
}

afterEach(() => {
  for (const repoPath of temporaryRepos.splice(0)) {
    cleanupTempDir(repoPath);
  }
});

describe("tests oracle", () => {
  it("parses common Vitest, Jest, and TAP failing test IDs", () => {
    const output = [
      "FAIL  tests/a.test.ts > suite > fails",
      "● suite › jest failure",
      "not ok 3 - tap failure",
      "× summary failure",
    ].join("\n");

    expect(parseFailingTestIds(output)).toEqual([
      "suite › jest failure",
      "tap failure",
      "tests/a.test.ts > suite > fails",
    ]);
  });

  it("passes when only baseline failures remain and the target test is no longer failing", () => {
    const evaluation = evaluateTestRun({
      exitCode: 1,
      timedOut: false,
      output: "FAIL tests/a.test.ts > a\nFAIL tests/b.test.ts > b",
      baselineFailingTests: [
        "tests/a.test.ts > a",
        "tests/b.test.ts > b",
      ],
      targetTestIds: ["tests/a.test.ts > a"],
    });

    expect(evaluation.passed).toBe(false);
    expect(evaluation.targetStillFailing).toEqual(["tests/a.test.ts > a"]);

    const fixedTarget = evaluateTestRun({
      exitCode: 1,
      timedOut: false,
      output: "FAIL tests/b.test.ts > b",
      baselineFailingTests: [
        "tests/a.test.ts > a",
        "tests/b.test.ts > b",
      ],
      targetTestIds: ["tests/a.test.ts > a"],
    });

    expect(fixedTarget.passed).toBe(true);
    expect(fixedTarget.status).toBe("pass");
  });

  it("fails on a new failure even when the target test passes", () => {
    const evaluation = evaluateTestRun({
      exitCode: 1,
      timedOut: false,
      output: "FAIL tests/a.test.ts > a\nFAIL tests/new.test.ts > new",
      baselineFailingTests: ["tests/a.test.ts > a"],
      targetTestIds: ["tests/a.test.ts > a"],
    });

    expect(evaluation.passed).toBe(false);
    expect(evaluation.newFailures).toEqual(["tests/new.test.ts > new"]);
  });

  it("fails when a non-zero test command emits no parseable failing test IDs", () => {
    const evaluation = evaluateTestRun({
      exitCode: 2,
      timedOut: false,
      output: "test runner crashed",
      baselineFailingTests: [],
    });

    expect(evaluation.passed).toBe(false);
    expect(evaluation.summary).toContain("without parseable failing test IDs");
  });

  it("returns skipped_no_runner when the target package has no test script", async () => {
    const repoPath = createRepo({
      "package.json": JSON.stringify({ scripts: { lint: "eslint ." } }),
    });

    const result = await runTestsOracle(repoPath);

    expect(result.gate).toBe("tests");
    expect(result.passed).toBe(false);
    expect(result.status).toBe("skipped_no_runner");
  });

  it("auto-detects the test script, snapshots baseline failures, and compares the next run", async () => {
    const repoPath = createRepo({
      "package.json": JSON.stringify({ scripts: { test: "node test-runner.mjs" } }),
      "test-runner.mjs": [
        "console.log(\"FAIL tests/a.test.ts > a\");",
        "process.exit(1);",
      ].join("\n"),
    });

    const snapshot = await snapshotFailingTests(repoPath);

    expect(snapshot.status).toBe("fail");
    expect(snapshot.failingTests).toEqual(["tests/a.test.ts > a"]);

    const baselineResult = await runTestsOracle(repoPath, {
      baselineFailingTests: snapshot.failingTests,
    });

    expect(baselineResult.passed).toBe(true);
    expect(baselineResult.status).toBe("pass");

    writeRepoFile(
      repoPath,
      "test-runner.mjs",
      [
        "console.log(\"FAIL tests/a.test.ts > a\");",
        "console.log(\"FAIL tests/new.test.ts > new\");",
        "process.exit(1);",
      ].join("\n"),
    );

    const regressionResult = await runTestsOracle(repoPath, {
      baselineFailingTests: snapshot.failingTests,
    });

    expect(regressionResult.passed).toBe(false);
    expect(regressionResult.summary).toContain("new test failure");
  });

  it("enforces the per-oracle timeout and reports timeout status", async () => {
    const repoPath = createRepo({
      "sleep.mjs": "setTimeout(() => {}, 5000);\n",
    });

    const result = await runTestsOracle(repoPath, {
      overrideCommand: "node sleep.mjs",
      timeoutMs: 100,
    });

    expect(result.passed).toBe(false);
    expect(result.status).toBe("timeout");
  });
});
