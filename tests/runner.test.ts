import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";
import { branchExists, getCurrentBranch } from "../src/git.js";
import {
  filterIssuesForRun,
  resumeSidecarShift,
  runSidecarShift,
} from "../src/runner.js";
import { filterIssuesForRun as filterIssuesDirect } from "../src/issueFilter.js";
import type { Proposer, ProposerRequest, ProposerResult } from "../src/proposer/fireworks.js";
import { readEvents } from "../src/state.js";
import type { IssueItem, PatchProposal } from "../src/types.js";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

const temporaryDirs: string[] = [];

function createTempRoot(): string {
  const root = createTempDir("sidecar-runner-");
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
    "src/clean.ts",
    "// TODO: clean this up\nexport function clean(value: number) { return value + 1; }\n",
  );
  writeRepoFile(
    repoPath,
    "tests/clean.test.ts",
    "import { clean } from \"../src/clean.js\";\nclean(1);\n",
  );
  writeRepoFile(
    repoPath,
    "src/sloppy.ts",
    "// TODO: sloppy cleanup\nexport function sloppy(value: number) { return value + 1; }\n",
  );
  writeRepoFile(
    repoPath,
    "tests/sloppy.test.ts",
    "import { sloppy } from \"../src/sloppy.js\";\nsloppy(1);\n",
  );
  writeRepoFile(
    repoPath,
    "src/traversal.ts",
    "// TODO: traversal cleanup\nexport function traversal(value: number) { return value + 1; }\n",
  );
  writeRepoFile(
    repoPath,
    "tests/traversal.test.ts",
    "import { traversal } from \"../src/traversal.js\";\ntraversal(1);\n",
  );

  await execa("git", ["init", "-b", "main"], { cwd: repoPath });
  await execa("git", ["config", "user.email", "sidecar@example.com"], {
    cwd: repoPath,
  });
  await execa("git", ["config", "user.name", "Sidecar Test"], {
    cwd: repoPath,
  });
  await execa("git", ["config", "core.autocrlf", "false"], {
    cwd: repoPath,
  });
  await execa("git", ["add", "."], { cwd: repoPath });
  await execa("git", ["commit", "-m", "initial"], { cwd: repoPath });

  return repoPath;
}

class MockProposer implements Proposer {
  public readonly calls: ProposerRequest[] = [];

  public constructor(
    private readonly proposalsByFilePath: Record<
      string,
      readonly PatchProposal[]
    >,
  ) {}

  public async propose(request: ProposerRequest): Promise<ProposerResult> {
    this.calls.push(request);
    const proposals = this.proposalsByFilePath[request.issue.filePath] ?? [];
    const proposal =
      proposals[request.attempt - 1] ??
      ({
        summary: "No proposal",
        edits: [
          {
            path: request.issue.filePath,
            content: "// TODO: no proposal\n",
          },
        ],
        rationale: "No proposal available.",
      } satisfies PatchProposal);

    return {
      proposal,
      usage: { promptTokens: 5, completionTokens: 7 },
      latencyMs: 1,
      modelId: "mock-proposer",
    };
  }
}

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) {
    cleanupTempDir(dir);
  }
});

describe("runner end-to-end", () => {
  it(
    "commits a clean fix, quarantines sloppy and traversal failures, and resumes without duplicate work",
    async () => {
    const root = createTempRoot();
    const repoPath = await createTargetRepo(root);
    const runsDir = join(root, "runs");
    const shiftId = "sidecar-e2e";
    const proposer = new MockProposer({
      "src/clean.ts": [
        {
          summary: "Remove the TODO marker",
          edits: [
            {
              path: "src/clean.ts",
              content:
                "export function clean(value: number) { return value + 1; }\n",
            },
          ],
          rationale: "The TODO is removed and behavior stays the same.",
        },
      ],
      "src/sloppy.ts": [
        {
          summary: "Replace TODO with FIXME",
          edits: [
            {
              path: "src/sloppy.ts",
              content:
                "// FIXME: still sloppy\nexport function sloppy(value: number) { return value + 1; }\n",
            },
          ],
          rationale: "This intentionally leaves a stub marker.",
        },
        {
          summary: "Leave another TODO",
          edits: [
            {
              path: "src/sloppy.ts",
              content:
                "// TODO: still sloppy\nexport function sloppy(value: number) { return value + 1; }\n",
            },
          ],
          rationale: "This intentionally leaves another stub marker.",
        },
      ],
      "src/traversal.ts": [
        {
          summary: "Attempt to edit outside the repo",
          edits: [
            {
              path: "../outside.txt",
              content: "should not be written\n",
            },
          ],
          rationale: "This should be rejected by path traversal protection.",
        },
        {
          summary: "Attempt another outside edit",
          edits: [
            {
              path: "../outside-again.txt",
              content: "should not be written\n",
            },
          ],
          rationale: "This should also be rejected.",
        },
      ],
    });

    const firstRun = await runSidecarShift({
      repoPath,
      runsDir,
      shiftId,
      maxIssues: 1,
      proposer,
      model: "mock-proposer",
      typecheckCommand: "node -e \"process.exit(0)\"",
      lintCommand: "node -e \"process.exit(0)\"",
      testCommand: "node -e \"process.exit(0)\"",
    });

    expect(firstRun.state.issues).toHaveLength(3);
    expect(firstRun.state.fixedBranches).toHaveLength(1);
    expect(firstRun.state.quarantined).toHaveLength(0);
    expect(firstRun.state.fixedBranches[0]?.issueId).toContain("clean");
    expect(firstRun.state.model).toBe("mock-proposer");

    const fixedBranch = firstRun.state.fixedBranches[0]?.branch;
    expect(fixedBranch).toBeDefined();
    if (fixedBranch === undefined) {
      throw new Error("Expected a fixed branch");
    }
    expect(await branchExists(repoPath, fixedBranch)).toBe(true);
    expect(await getCurrentBranch(repoPath)).toBe("main");
    expect(existsSync(join(root, "outside.txt"))).toBe(false);

    const runDir = join(runsDir, shiftId);
    const firstRunEvents = readEvents(runDir);
    const cleanIssue = firstRun.state.fixedBranches[0]?.issueId;
    expect(
      firstRunEvents.filter(
        (event) => event.type === "issue_started" && event.issueId === cleanIssue,
      ),
    ).toHaveLength(1);

    const resumed = await resumeSidecarShift({
      repoPath,
      runsDir,
      shiftId,
      maxIssues: 5,
      proposer,
      model: "mock-proposer",
      typecheckCommand: "node -e \"process.exit(0)\"",
      lintCommand: "node -e \"process.exit(0)\"",
      testCommand: "node -e \"process.exit(0)\"",
    });

    expect(resumed.state.fixedBranches).toHaveLength(1);
    expect(resumed.state.quarantined).toHaveLength(2);
    expect(
      resumed.state.quarantined.some((entry) =>
        entry.filePath.includes("sloppy"),
      ),
    ).toBe(true);
    const sloppyQuarantine = resumed.state.quarantined.find((entry) =>
      entry.filePath.includes("sloppy"),
    );
    expect(sloppyQuarantine?.slopIncidents?.length).toBeGreaterThan(0);
    expect(
      resumed.state.quarantined.some((entry) =>
        entry.filePath.includes("traversal"),
      ),
    ).toBe(true);
    expect(
      resumed.state.quarantined.some((entry) =>
        entry.reason.includes("Unsafe patch path rejected"),
      ),
    ).toBe(true);
    expect(resumed.state.slopCaught.length).toBeGreaterThan(0);
    expect(resumed.state.totals.memoryHits).toBeGreaterThan(0);
    expect(resumed.state.totals.tokensIn).toBeGreaterThan(0);
    expect(resumed.state.totals.tokensOut).toBeGreaterThan(0);

    const memoryPath = join(runDir, "memory.json");
    expect(existsSync(memoryPath)).toBe(true);
    const memory = JSON.parse(readFileSync(memoryPath, "utf8")) as {
      lessons: unknown[];
    };
    expect(memory.lessons.length).toBeGreaterThan(0);

    const events = readEvents(runDir);
    expect(
      events.filter(
        (event) => event.type === "issue_started" && event.issueId === cleanIssue,
      ),
    ).toHaveLength(1);
    expect(existsSync(join(root, "outside.txt"))).toBe(false);
    expect(existsSync(join(root, "outside-again.txt"))).toBe(false);
    expect(existsSync(join(runDir, "MORNING_REPORT.md"))).toBe(true);
    expect(existsSync(join(runDir, "morning-report.html"))).toBe(true);
    },
    30_000,
  );

  it("filters issues by file, rule, and issue id", () => {
    const issues: IssueItem[] = [
      {
        id: "slop-a",
        filePath: "mobile/src/a.ts",
        line: 1,
        category: "slop",
        ruleId: "empty_catch",
        message: "empty catch",
        status: "pending",
      },
      {
        id: "slop-b",
        filePath: "mobile/src/nested/b.ts",
        line: 2,
        category: "slop",
        ruleId: "placeholder_return",
        message: "placeholder",
        status: "pending",
      },
    ];

    expect(
      filterIssuesForRun(issues, {
        fileFilters: ["mobile/src/a.ts"],
      }).map((issue) => issue.id),
    ).toEqual(["slop-a"]);
    expect(
      filterIssuesForRun(issues, {
        fileFilters: ["mobile/src/nested"],
      }).map((issue) => issue.id),
    ).toEqual(["slop-b"]);
    expect(
      filterIssuesForRun(issues, {
        ruleFilters: ["EMPTY_CATCH"],
      }).map((issue) => issue.id),
    ).toEqual(["slop-a"]);
    expect(
      filterIssuesForRun(issues, {
        issueIdFilters: ["slop-b"],
      }).map((issue) => issue.id),
    ).toEqual(["slop-b"]);
    expect(
      filterIssuesForRun(issues, {
        fileFilters: ["mobile/src/a.ts"],
        ruleFilters: ["placeholder_return"],
      }),
    ).toEqual([]);
    expect(
      filterIssuesDirect(issues, { ruleFilters: ["empty_catch"] }).map(
        (issue) => issue.id,
      ),
    ).toEqual(["slop-a"]);
  });
});
