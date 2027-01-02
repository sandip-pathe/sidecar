import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runSidecarShift } from "../src/runner.js";
import { getRunCheckpointPath } from "../src/omega/checkpoint.js";
import { runScout } from "../src/omega/scout.js";
import { SonarQubeCloudClient } from "../src/sonar.js";
import type { TirionRunResult } from "../src/types.js";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

const temporaryDirs: string[] = [];
const originalSonarToken = process.env.SONAR_TOKEN;
const originalSonarProjectKey = process.env.SONAR_PROJECT_KEY;
const originalSonarOrg = process.env.SONAR_ORG;

function createTempRoot(): string {
  const root = createTempDir("sidecar-scout-");
  temporaryDirs.push(root);
  return root;
}

async function createTargetRepo(root: string): Promise<string> {
  const repoPath = join(root, "target-repo");
  writeRepoFile(
    repoPath,
    "package.json",
    JSON.stringify(
      {
        private: true,
        scripts: {
          typecheck: "node -e \"process.exit(0)\"",
          lint: "node -e \"process.exit(0)\"",
          test: "node -e \"process.exit(0)\"",
        },
      },
      null,
      2,
    ),
  );
  writeRepoFile(
    repoPath,
    "src/todo.ts",
    "// TODO: remove marker\nexport const value = 1;\n",
  );
  await execa("git", ["init", "-b", "main"], { cwd: repoPath });
  await execa("git", ["config", "user.email", "sidecar@example.com"], {
    cwd: repoPath,
  });
  await execa("git", ["config", "user.name", "Sidecar Test"], {
    cwd: repoPath,
  });
  await execa("git", ["add", "."], { cwd: repoPath });
  await execa("git", ["commit", "-m", "initial"], { cwd: repoPath });
  return repoPath;
}

afterEach(() => {
  if (originalSonarToken === undefined) {
    delete process.env.SONAR_TOKEN;
  } else {
    process.env.SONAR_TOKEN = originalSonarToken;
  }
  if (originalSonarProjectKey === undefined) {
    delete process.env.SONAR_PROJECT_KEY;
  } else {
    process.env.SONAR_PROJECT_KEY = originalSonarProjectKey;
  }
  if (originalSonarOrg === undefined) {
    delete process.env.SONAR_ORG;
  } else {
    process.env.SONAR_ORG = originalSonarOrg;
  }

  for (const directory of temporaryDirs.splice(0)) {
    cleanupTempDir(directory);
  }
});

describe("Scout agent and Omega crew integration", () => {
  it("deduplicates Sonar + local findings, filters protected paths, and prioritizes security", async () => {
    const root = createTempRoot();
    const repoPath = await createTargetRepo(root);
    writeRepoFile(repoPath, "src/security.ts", "export const token = 'x';\n");
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));

      if (url.pathname === "/api/issues/search") {
        return new Response(
          JSON.stringify({
            total: 4,
            issues: [
              {
                key: "sonar-sec",
                rule: "typescript:S2068",
                component: "sidecar-project:src/security.ts",
                line: 1,
                message: "Hard-coded credential",
                type: "VULNERABILITY",
                severity: "BLOCKER",
              },
              {
                key: "sonar-dup-1",
                rule: "typescript:S100",
                component: "sidecar-project:src/todo.ts",
                line: 1,
                message: "Rename function",
                type: "CODE_SMELL",
                severity: "MINOR",
              },
              {
                key: "sonar-dup-2",
                rule: "typescript:S100",
                component: "sidecar-project:src/todo.ts",
                line: 1,
                message: "Rename function",
                type: "CODE_SMELL",
                severity: "MINOR",
              },
              {
                key: "sonar-protected",
                rule: "json:S100",
                component: "sidecar-project:package.json",
                line: 1,
                message: "Protected file",
                type: "CODE_SMELL",
                severity: "MINOR",
              },
            ],
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }

      return new Response(
        JSON.stringify({
          projectStatus: { status: "OK", conditions: [] },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    });
    const sonarClient = new SonarQubeCloudClient({
      config: {
        token: "test-token",
        projectKey: "sidecar-project",
        organization: "sidecar-org",
        hostUrl: "https://sonar.example.test",
      },
      fetchImpl,
    });

    const scout = await runScout({
      repoPath,
      sonarClient,
      typecheckCommand: "node -e \"process.exit(0)\"",
      lintCommand: "node -e \"process.exit(0)\"",
      testCommand: "node -e \"process.exit(0)\"",
    });

    expect(scout.sonar.passed).toBe(true);
    expect(scout.initialOpenIssues).toBe(4);
    expect(scout.queue[0]?.category).toBe("security");
    expect(scout.queue[0]?.source).toBe("sonar");
    expect(scout.queue.some((issue) => issue.filePath === "package.json")).toBe(
      false,
    );
    expect(
      scout.queue.filter(
        (issue) =>
          issue.filePath === "src/todo.ts" &&
          issue.ruleId === "sonar:typescript:S100",
      ),
    ).toHaveLength(1);
    expect(
      scout.queue.some(
        (issue) =>
          issue.filePath === "src/todo.ts" &&
          issue.ruleId === "todo_fixme_stub",
      ),
    ).toBe(true);
  });

  it("ignores Sonar env credentials in runScout unless explicitly enabled", async () => {
    process.env.SONAR_TOKEN = "sonar-secret";
    process.env.SONAR_PROJECT_KEY = "sidecar-project";
    process.env.SONAR_ORG = "sidecar-org";
    const root = createTempRoot();
    const repoPath = await createTargetRepo(root);

    const scout = await runScout({ repoPath });

    expect(scout.sonar.configured).toBe(false);
    expect(scout.sonar.status).toBe("NOT_CONFIGURED");
    expect(scout.sonarIssueCount).toBe(0);
  });

  it("runs the default Omega crew path end-to-end through runSidecarShift", async () => {
    process.env.SONAR_TOKEN = "sonar-secret";
    process.env.SONAR_PROJECT_KEY = "sidecar-project";
    process.env.SONAR_ORG = "sidecar-org";
    const root = createTempRoot();
    const repoPath = await createTargetRepo(root);
    const runsDir = join(root, "runs");
    const mechanicResult: TirionRunResult = {
      workerMode: "api",
      status: "succeeded",
      command: "fixture-api-worker",
      exitCode: 0,
      durationMs: 1,
      timedOut: false,
      stdout: "fixed",
      stderr: "",
      promptPreview: "prompt",
    };

    const result = await runSidecarShift({
      repoPath,
      runsDir,
      shiftId: "crew-e2e",
      maxIssues: 1,
      worker: "api",
      mechanicHandler: async ({ repoPath: targetRepo, issue }) => {
        writeRepoFile(
          targetRepo,
          issue.filePath,
          "export const value = 1;\n",
        );
        return mechanicResult;
      },
      typecheckCommand: "node -e \"process.exit(0)\"",
      lintCommand: "node -e \"process.exit(0)\"",
      testCommand: "node -e \"process.exit(0)\"",
    });

    expect(result.processedCount).toBe(1);
    expect(result.state.fixedBranches).toHaveLength(1);
    expect(result.state.fixedBranches[0]?.branch).toMatch(/^sidecar\//);
    expect(result.state.sonar?.configured).toBe(false);
    expect(result.state.sonar?.status).toBe("NOT_CONFIGURED");
    expect(existsSync(getRunCheckpointPath(repoPath, "crew-e2e"))).toBe(true);
    expect(existsSync(join(repoPath, ".sidecar", "memory", "sidecar.json"))).toBe(
      true,
    );
    const checkpoint = JSON.parse(
      readFileSync(getRunCheckpointPath(repoPath, "crew-e2e"), "utf8"),
    ) as { status: string };
    expect(checkpoint.status).toBe("completed");
    const markdown = readFileSync(result.markdownPath, "utf8");
    expect(markdown).toContain("Proven Fixes");
    expect(markdown).not.toContain("SonarQube");
    expect(markdown).toContain("Needs Human Attention");
    const log = readFileSync(result.state.logPaths?.human ?? "", "utf8");
    expect(log).toContain("Scout -> Mechanic -> Gatekeeper");
    expect(log).toContain("TIRION issue=");
    expect(log).not.toContain("SONAR_GATE");
    expect(log).not.toContain("sonar=");
  });
});
