import { afterEach, describe, expect, it, vi } from "vitest";
import {
  evaluateGatekeeper,
  runGatekeeperOracles,
  runSonarGate,
  runTestsWithFlakeFilter,
} from "../src/omega/gatekeeper.js";
import { SonarQubeCloudClient } from "../src/sonar.js";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

const temporaryDirs: string[] = [];

function createTempRoot(): string {
  const root = createTempDir("sidecar-gatekeeper-");
  temporaryDirs.push(root);
  return root;
}

afterEach(() => {
  for (const directory of temporaryDirs.splice(0)) {
    cleanupTempDir(directory);
  }
});

describe("Gatekeeper flake filter and SonarQube gate", () => {
  it("reruns a failing test once and passes it as flaky when the rerun is green", async () => {
    const repoPath = createTempRoot();
    writeRepoFile(
      repoPath,
      "fake-test.mjs",
      [
        "import { existsSync, writeFileSync } from 'node:fs';",
        "if (!existsSync('counter.txt')) {",
        "  writeFileSync('counter.txt', '1');",
        "  console.log('FAIL tests/flaky.test.ts > flaky test');",
        "  process.exit(1);",
        "}",
        "console.log('PASS tests/flaky.test.ts > flaky test');",
        "process.exit(0);",
        "",
      ].join("\n"),
    );

    const result = await runTestsWithFlakeFilter({
      repoPath,
      overrideCommand: "node fake-test.mjs",
      baselineFailingTests: [],
      timeoutMs: 5_000,
    });

    expect(result.result.passed).toBe(true);
    expect(result.result.status).toBe("pass");
    expect(result.result.summary).toContain("Flaky test(s) passed on rerun");
    expect(result.flakyTests).toEqual([
      "tests/flaky.test.ts > flaky test",
    ]);
  });

  it("fails the SonarQube gate when the Quality Gate is ERROR and includes it in failed gates", async () => {
    const client = new SonarQubeCloudClient({
      config: {
        token: "test-token",
        projectKey: "sidecar-project",
        organization: "sidecar-org",
        hostUrl: "https://sonar.example.test",
      },
      fetchImpl: vi.fn(async () =>
        new Response(
          JSON.stringify({
            projectStatus: {
              status: "ERROR",
              conditions: [
                {
                  metricKey: "bugs",
                  comparator: "GT",
                  errorThreshold: "0",
                  actualValue: "2",
                  status: "ERROR",
                },
              ],
            },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
      ),
    });
    const gate = await runSonarGate(client);
    const evaluation = evaluateGatekeeper([], [], gate);

    expect(gate.configured).toBe(true);
    expect(gate.passed).toBe(false);
    expect(gate.status).toBe("ERROR");
    expect(evaluation.passed).toBe(false);
    expect(evaluation.failedGates).toContain("sonarqube");
    expect(evaluation.evidence).toContain("bugs");
  });

  it("degrades gracefully when no SonarQube client is configured", async () => {
    const gate = await runSonarGate(undefined);

    expect(gate.configured).toBe(false);
    expect(gate.status).toBe("NOT_CONFIGURED");
    expect(gate.passed).toBe(true);
  });

  it("invokes the five-oracle runner through the gatekeeper wrapper", async () => {
    const repoPath = createTempRoot();
    const result = await runGatekeeperOracles({
      repoPath,
      issue: {
        id: "issue-1",
        filePath: "src/a.ts",
        line: 1,
        category: "lint",
        ruleId: "no-example",
        message: "example",
        status: "pending",
      },
      baseline: {
        failingTests: [],
        slopFingerprints: [],
        typecheckDiagnostics: [],
        lintDiagnostics: [],
        capturedAt: "2026-12-22T00:00:00.000Z",
      },
      baseRef: "HEAD",
      diffStats: {
        filesChanged: 1,
        linesAdded: 1,
        linesDeleted: 0,
        files: [
          {
            path: "src/a.ts",
            linesAdded: 1,
            linesDeleted: 0,
            binary: false,
          },
        ],
      },
      oracleRunner: async () => [
        {
          gate: "tests",
          passed: true,
          status: "pass",
          durationMs: 1,
          summary: "Tests passed",
        },
      ],
    });

    expect(result.oracleResults).toHaveLength(1);
    expect(result.oracleResults[0]?.gate).toBe("tests");
  });
});
