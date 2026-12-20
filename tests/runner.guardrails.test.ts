import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";
import { runSidecarShift } from "../src/runner.js";
import type {
  Proposer,
  ProposerRequest,
  ProposerResult,
} from "../src/proposer/fireworks.js";
import type { PatchProposal } from "../src/types.js";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

const temporaryDirs: string[] = [];

function createTempRoot(): string {
  const root = createTempDir("sidecar-runner-guardrails-");
  temporaryDirs.push(root);
  return root;
}

async function createTargetRepo(root: string): Promise<string> {
  const repoPath = `${root}/target-repo`;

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
    "src/first.ts",
    "// TODO: first\nexport function first(value: number) { return value + 1; }\n",
  );
  writeRepoFile(
    repoPath,
    "tests/first.test.ts",
    'import { first } from "../src/first.js";\nfirst(1);\n',
  );
  writeRepoFile(
    repoPath,
    "src/second.ts",
    "// TODO: second\nexport function second(value: number) { return value + 2; }\n",
  );
  writeRepoFile(
    repoPath,
    "tests/second.test.ts",
    'import { second } from "../src/second.js";\nsecond(1);\n',
  );

  await execa("git", ["init", "-b", "main"], { cwd: repoPath });
  await execa("git", ["config", "user.email", "human@example.com"], {
    cwd: repoPath,
  });
  await execa("git", ["config", "user.name", "Human Test"], {
    cwd: repoPath,
  });
  await execa("git", ["add", "."], { cwd: repoPath });
  await execa("git", ["commit", "-m", "initial"], { cwd: repoPath });

  return repoPath;
}

class FixTodoProposer implements Proposer {
  public async propose(request: ProposerRequest): Promise<ProposerResult> {
    const proposal: PatchProposal = {
      summary: "Remove the TODO marker",
      edits: [
        {
          path: request.issue.filePath,
          content:
            "export function first(value: number) { return value + 1; }\n",
        },
      ],
      rationale: "The TODO marker is removed without changing behavior.",
    };

    if (request.issue.filePath.endsWith("second.ts")) {
      proposal.edits[0] = {
        path: request.issue.filePath,
        content:
          "export function second(value: number) { return value + 2; }\n",
      };
    }

    return {
      proposal,
      usage: {
        promptTokens: 5,
        completionTokens: 7,
        costUsd: 0.000001,
      },
      latencyMs: 1,
      modelId: "mock-proposer",
    };
  }
}

afterEach(() => {
  for (const directory of temporaryDirs.splice(0)) {
    cleanupTempDir(directory);
  }
});

describe("overnight runner guardrails", () => {
  it("stops before the first issue when the cost cap is already reached", async () => {
    const root = createTempRoot();
    const repoPath = await createTargetRepo(root);

    const result = await runSidecarShift({
      repoPath,
      runsDir: `${root}/runs`,
      shiftId: "cost-cap",
      maxIssues: 5,
      maxCostUsd: 0,
      proposer: new FixTodoProposer(),
      model: "mock-proposer",
      typecheckCommand: "node -e \"process.exit(0)\"",
      lintCommand: "node -e \"process.exit(0)\"",
      testCommand: "node -e \"process.exit(0)\"",
    });

    expect(result.processedCount).toBe(0);
    expect(result.state.fixedBranches).toHaveLength(0);
    expect(result.state.issues.every((issue) => issue.status === "pending")).toBe(
      true,
    );
  });

  it("stops before the first issue when the hour cap is already reached", async () => {
    const root = createTempRoot();
    const repoPath = await createTargetRepo(root);

    const result = await runSidecarShift({
      repoPath,
      runsDir: `${root}/runs`,
      shiftId: "hour-cap",
      maxIssues: 5,
      maxHours: 0,
      proposer: new FixTodoProposer(),
      model: "mock-proposer",
      typecheckCommand: "node -e \"process.exit(0)\"",
      lintCommand: "node -e \"process.exit(0)\"",
      testCommand: "node -e \"process.exit(0)\"",
    });

    expect(result.processedCount).toBe(0);
    expect(result.state.fixedBranches).toHaveLength(0);
  });

  it("processes the full pending queue with --until-complete", async () => {
    const root = createTempRoot();
    const repoPath = await createTargetRepo(root);

    const result = await runSidecarShift({
      repoPath,
      runsDir: `${root}/runs`,
      shiftId: "until-complete",
      maxIssues: 1,
      untilComplete: true,
      proposer: new FixTodoProposer(),
      model: "mock-proposer",
      typecheckCommand: "node -e \"process.exit(0)\"",
      lintCommand: "node -e \"process.exit(0)\"",
      testCommand: "node -e \"process.exit(0)\"",
    });

    expect(result.processedCount).toBe(2);
    expect(result.state.fixedBranches).toHaveLength(2);
    expect(result.state.issues.every((issue) => issue.status === "fixed")).toBe(
      true,
    );
  });
});
