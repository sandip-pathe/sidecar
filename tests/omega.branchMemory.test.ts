import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";
import { branchExists } from "../src/git.js";
import { SidecarOmegaMemory, SIDECAR_MEMORY_FILE, SIDECAR_MEMORY_DIR } from "../src/omega/memory.js";
import { runSidecarShift } from "../src/runner.js";
import { lessonMatchesIssue } from "../src/state.js";
import type { IssueItem, TirionRunResult } from "../src/types.js";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

const temporaryDirs: string[] = [];

const originalSonarToken = process.env.SONAR_TOKEN;
const originalSonarProjectKey = process.env.SONAR_PROJECT_KEY;
const originalSonarOrg = process.env.SONAR_ORG;

function createTempRoot(): string {
  const root = createTempDir("sidecar-branch-memory-");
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
  writeRepoFile(
    repoPath,
    "src/other.ts",
    "// TODO: remove marker\nexport const other = 2;\n",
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

function fixedResult(): TirionRunResult {
  return {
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
}

function failedResult(): TirionRunResult {
  return {
    workerMode: "api",
    status: "failed",
    command: "fixture-api-worker",
    exitCode: 1,
    durationMs: 1,
    timedOut: false,
    stdout: "",
    stderr: "boom",
    promptPreview: "prompt",
    error: "worker crashed",
  };
}

function fixHandler(): (
  context: { repoPath: string; issue: IssueItem },
) => Promise<TirionRunResult> {
  return async ({ repoPath, issue }) => {
    writeRepoFile(
      repoPath,
      issue.filePath,
      "export const value = 1;\n",
    );
    return fixedResult();
  };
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

describe("branch collision across repeated runs", () => {
  it("skips issues whose sidecar branch already exists instead of failing", async () => {
    process.env.SONAR_TOKEN = "sonar-secret";
    process.env.SONAR_PROJECT_KEY = "sidecar-project";
    process.env.SONAR_ORG = "sidecar-org";
    const root = createTempRoot();
    const repoPath = await createTargetRepo(root);
    const runsDir = join(root, "runs");

    const first = await runSidecarShift({
      repoPath,
      runsDir,
      shiftId: "run-one",
      maxIssues: 5,
      worker: "api",
      fileFilters: ["src/todo.ts"],
      mechanicHandler: fixHandler(),
      typecheckCommand: "node -e \"process.exit(0)\"",
      lintCommand: "node -e \"process.exit(0)\"",
      testCommand: "node -e \"process.exit(0)\"",
    });

    expect(first.processedCount).toBe(1);
    expect(first.state.fixedBranches).toHaveLength(1);
    const earlierBranch = first.state.fixedBranches[0]?.branch ?? "";
    expect(earlierBranch).toMatch(/^sidecar\//);
    expect(await branchExists(repoPath, earlierBranch)).toBe(true);

    const second = await runSidecarShift({
      repoPath,
      runsDir,
      shiftId: "run-two",
      maxIssues: 5,
      worker: "api",
      mechanicHandler: fixHandler(),
      typecheckCommand: "node -e \"process.exit(0)\"",
      lintCommand: "node -e \"process.exit(0)\"",
      testCommand: "node -e \"process.exit(0)\"",
    });

    expect(second.processedCount).toBe(1);
    expect(second.state.fixedBranches).toHaveLength(1);
    expect(second.state.fixedBranches[0]?.issueId).not.toBe(
      first.state.fixedBranches[0]?.issueId,
    );
    expect(await branchExists(repoPath, earlierBranch)).toBe(true);

    const log = readFileSync(second.state.logPaths?.human ?? "", "utf8");
    expect(log).toContain("existingBranches=1");
    expect(
      (second.state.needsYou ?? []).some((item) =>
        item.includes(earlierBranch),
      ),
    ).toBe(true);
  });
});

describe("cross-run Omega lesson memory", () => {
  it("records a failure lesson and recalls it into the next run's prompt", async () => {
    process.env.SONAR_TOKEN = "sonar-secret";
    process.env.SONAR_PROJECT_KEY = "sidecar-project";
    process.env.SONAR_ORG = "sidecar-org";
    const root = createTempRoot();
    const repoPath = await createTargetRepo(root);
    const runsDir = join(root, "runs");

    const first = await runSidecarShift({
      repoPath,
      runsDir,
      shiftId: "memory-one",
      maxIssues: 1,
      worker: "api",
      mechanicHandler: async () => failedResult(),
      typecheckCommand: "node -e \"process.exit(0)\"",
      lintCommand: "node -e \"process.exit(0)\"",
      testCommand: "node -e \"process.exit(0)\"",
    });

    expect(first.state.quarantined).toHaveLength(1);
    expect(
      existsSync(
        join(repoPath, SIDECAR_MEMORY_DIR, SIDECAR_MEMORY_FILE),
      ),
    ).toBe(true);

    const prompts: string[] = [];
    const second = await runSidecarShift({
      repoPath,
      runsDir,
      shiftId: "memory-two",
      maxIssues: 1,
      worker: "api",
      mechanicHandler: async ({ issue, prompt }) => {
        prompts.push(prompt);
        writeRepoFile(
          repoPath,
          issue.filePath,
          "export const value = 1;\n",
        );
        return fixedResult();
      },
      typecheckCommand: "node -e \"process.exit(0)\"",
      lintCommand: "node -e \"process.exit(0)\"",
      testCommand: "node -e \"process.exit(0)\"",
    });

    expect(second.processedCount).toBe(1);
    expect(second.state.fixedBranches).toHaveLength(1);
    expect(second.state.totals.memoryHits).toBeGreaterThan(0);
    expect(prompts.join("\n")).toContain("PRIOR LESSONS");
    expect(prompts.join("\n")).toContain(
      "Mechanic worker failed: worker crashed",
    );
    const log = readFileSync(second.state.logPaths?.human ?? "", "utf8");
    expect(log).toContain("MEMORY_RECALLED");
  });

  it("scopes recalled lessons by file and reloads them from the shared file", async () => {
    const root = createTempRoot();
    const filePath = join(root, SIDECAR_MEMORY_DIR, SIDECAR_MEMORY_FILE);
    const memory = new SidecarOmegaMemory(filePath);
    const issue: IssueItem = {
      id: "issue-a",
      filePath: "src/a.ts",
      line: 1,
      category: "slop",
      ruleId: "todo_fixme_stub",
      message: "TODO marker",
      status: "pending",
      source: "local",
    };

    await memory.recordLesson({
      runId: "run-1",
      issueId: issue.id,
      lesson: {
        id: `${issue.id}-mechanic-final`,
        scope: issue.filePath,
        lesson: "Mechanic worker failed: worker crashed",
        hits: 0,
        filePath: issue.filePath,
      },
    });

    const recalled = await new SidecarOmegaMemory(filePath).recallLessons(issue);
    expect(recalled.map((lesson) => lesson.id)).toEqual([
      `${issue.id}-mechanic-final`,
    ]);
    expect(
      lessonMatchesIssue(recalled[0] ?? {
        id: "missing",
        scope: "*",
        lesson: "missing",
        hits: 0,
      }, issue),
    ).toBe(true);

    const otherFile: IssueItem = { ...issue, id: "issue-b", filePath: "src/b.ts" };
    expect(await memory.recallLessons(otherFile)).toHaveLength(0);
  });
});
