import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";
import { buildCompactContext } from "../src/context.js";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

const temporaryDirs: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirs.splice(0)) {
    cleanupTempDir(directory);
  }
});

describe("compact LLM context", () => {
  it("sends only the relevant diff, log tail, and imported context", async () => {
    const repoPath = createTempDir("sidecar-context-");
    temporaryDirs.push(repoPath);

    await execa("git", ["init", "-b", "main"], { cwd: repoPath });
    await execa("git", ["config", "user.email", "human@example.com"], {
      cwd: repoPath,
    });
    await execa("git", ["config", "user.name", "Human Test"], {
      cwd: repoPath,
    });
    writeRepoFile(
      repoPath,
      "src/main.ts",
      'import { helper } from "./helper.js";\nexport const main = helper(1);\n',
    );
    writeRepoFile(
      repoPath,
      "src/helper.ts",
      "export function helper(value: number) {\n  return value + 1;\n}\n",
    );
    writeRepoFile(repoPath, "src/unrelated.ts", "export const unrelated = 1;\n");
    await execa("git", ["add", "."], { cwd: repoPath });
    await execa("git", ["commit", "-m", "initial"], { cwd: repoPath });

    writeRepoFile(
      repoPath,
      "src/main.ts",
      'import { helper } from "./helper.js";\nexport const main = helper(2);\n',
    );
    writeRepoFile(repoPath, "src/noise.ts", "export const noise = true;\n");

    const logText = Array.from(
      { length: 10 },
      (_, index) => `log line ${index + 1}`,
    ).join("\n");

    const context = await buildCompactContext({
      repoPath,
      changedFiles: ["src/main.ts"],
      logText,
      baseRef: "HEAD",
      maxDiffLines: 5,
      maxLogLines: 3,
      maxImportedFiles: 2,
      maxImportedLines: 5,
    });

    expect(context.diff).toContain("src/main.ts");
    expect(context.diff).not.toContain("src/noise.ts");
    expect(context.diff).not.toContain("src/unrelated.ts");
    expect(context.logTail).toBe(
      "log line 8\nlog line 9\nlog line 10",
    );
    expect(context.importedContext).toContain("### src/helper.ts");
    expect(context.importedContext).toContain("return value + 1");
    expect(context.importedContext).not.toContain("src/unrelated.ts");
    expect(context.truncated).toBe(true);
  });

  it("resolves dotted test filenames to real source imports and includes branch diff and repo files", async () => {
    const repoPath = createTempDir("sidecar-context-dotted-");
    temporaryDirs.push(repoPath);

    await execa("git", ["init", "-b", "main"], { cwd: repoPath });
    await execa("git", ["config", "user.email", "human@example.com"], {
      cwd: repoPath,
    });
    await execa("git", ["config", "user.name", "Human Test"], {
      cwd: repoPath,
    });
    writeRepoFile(
      repoPath,
      "src/github/status.ts",
      "export function formatStatus(): string {\n  return `processed_status=pass`;\n}\n",
    );
    writeRepoFile(
      repoPath,
      "tests/github.status.test.ts",
      'import { formatStatus } from "../src/github/status.js";\nimport { describe, expect, it } from "vitest";\n\ndescribe("status", () => {\n  it("formats", () => {\n    expect(formatStatus()).toBe("processed_status=pass");\n  });\n});\n',
    );
    writeRepoFile(repoPath, "src/unrelated.ts", "export const unrelated = 1;\n");
    await execa("git", ["add", "."], { cwd: repoPath });
    await execa("git", ["commit", "-m", "initial"], { cwd: repoPath });
    await execa("git", ["switch", "-c", "feature"], { cwd: repoPath });

    writeRepoFile(
      repoPath,
      "src/github/status.ts",
      "export function formatStatus(): string {\n  return `processed-status=pass`;\n}\n",
    );
    await execa("git", ["add", "."], { cwd: repoPath });
    await execa("git", ["commit", "-m", "break status key"], {
      cwd: repoPath,
    });

    const context = await buildCompactContext({
      repoPath,
      changedFiles: ["tests/github.status.test.ts"],
      logText:
        "FAIL tests/github.status.test.ts > status > formats\nAssertionError: expected processed-status=pass",
      baseRef: "HEAD",
      branchBaseRef: "main",
    });

    expect(context.importedContext).toContain("### tests/github.status.test.ts");
    expect(context.importedContext).toContain("### src/github/status.ts");
    expect(context.importedContext).toContain("processed-status=pass");
    expect(context.importedContext).not.toContain("src/unrelated.ts");
    expect(context.diff).toContain("Branch diff (main...HEAD)");
    expect(context.diff).toContain("processed-status=pass");
    expect(context.repoFiles).toContain("tests/github.status.test.ts");
    expect(context.repoFiles).toContain("src/github/status.ts");
    expect(context.repoFiles).not.toContain("node_modules/");
  });
});
