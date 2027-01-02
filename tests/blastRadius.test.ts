import { execFileSync } from "node:child_process";
import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateBlastRadius,
  isProtectedPath,
  runBlastRadiusOracle,
} from "../src/oracles/blastRadius.js";
import type { DiffStats } from "../src/types.js";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

const temporaryRepos: string[] = [];

async function createGitRepo(): Promise<string> {
  const repoPath = createTempDir("sidecar-blast-");
  temporaryRepos.push(repoPath);

  await execa("git", ["init", "-b", "main"], { cwd: repoPath });
  await execa("git", ["config", "user.email", "human@example.com"], {
    cwd: repoPath,
  });
  await execa("git", ["config", "user.name", "Human Test"], {
    cwd: repoPath,
  });
  await execa("git", ["config", "core.autocrlf", "false"], {
    cwd: repoPath,
  });
  writeRepoFile(repoPath, "src/a.ts", "export const a = 1;\n");
  await execa("git", ["add", "."], { cwd: repoPath });
  await execa("git", ["commit", "-m", "initial"], { cwd: repoPath });

  return repoPath;
}

afterEach(() => {
  for (const repoPath of temporaryRepos.splice(0)) {
    cleanupTempDir(repoPath);
  }
});

function stats(
  files: Array<{
    path: string;
    linesAdded: number;
    linesDeleted?: number;
    binary?: boolean;
  }>,
): DiffStats {
  const normalizedFiles = files.map((file) => ({
    path: file.path,
    linesAdded: file.linesAdded,
    linesDeleted: file.linesDeleted ?? 0,
    binary: file.binary ?? false,
  }));

  return {
    filesChanged: normalizedFiles.length,
    linesAdded: normalizedFiles.reduce(
      (total, file) => total + file.linesAdded,
      0,
    ),
    linesDeleted: normalizedFiles.reduce(
      (total, file) => total + file.linesDeleted,
      0,
    ),
    files: normalizedFiles,
  };
}

describe("blastRadius", () => {
  it("passes a small diff within file and line limits", () => {
    const evaluation = evaluateBlastRadius(
      stats([
        { path: "src/a.ts", linesAdded: 10, linesDeleted: 4 },
        { path: "src/b.ts", linesAdded: 6, linesDeleted: 2 },
      ]),
    );

    expect(evaluation.passed).toBe(true);
    expect(evaluation.totalLinesChanged).toBe(22);
    expect(evaluation.reasons).toEqual([]);
  });

  it("rejects diffs exceeding maxFilesChanged", () => {
    const evaluation = evaluateBlastRadius(
      stats([
        { path: "src/a.ts", linesAdded: 1 },
        { path: "src/b.ts", linesAdded: 1 },
        { path: "src/c.ts", linesAdded: 1 },
      ]),
    );

    expect(evaluation.passed).toBe(false);
    expect(evaluation.reasons.join(" ")).toContain(
      "Files changed 3 exceeds limit 2",
    );
  });

  it("rejects diffs exceeding maxLinesChanged using added plus deleted lines", () => {
    const evaluation = evaluateBlastRadius(
      stats([{ path: "src/a.ts", linesAdded: 40, linesDeleted: 21 }]),
    );

    expect(evaluation.passed).toBe(false);
    expect(evaluation.totalLinesChanged).toBe(61);
    expect(evaluation.reasons.join(" ")).toContain(
      "Lines changed 61 exceeds limit 60",
    );
  });

  it("rejects protected paths including env files, package.json, CI workflows, and lockfiles", () => {
    const protectedFiles = [
      "package.json",
      ".env",
      ".env.local",
      ".github/workflows/ci.yml",
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
    ];

    for (const filePath of protectedFiles) {
      expect(isProtectedPath(filePath)).toBe(true);
    }

    const evaluation = evaluateBlastRadius(
      stats([
        { path: "src/a.ts", linesAdded: 1 },
        { path: ".env.production", linesAdded: 1 },
      ]),
    );

    expect(evaluation.passed).toBe(false);
    expect(evaluation.protectedFiles).toEqual([".env.production"]);
    expect(evaluation.reasons.join(" ")).toContain("Protected paths touched");
  });

  it("allows only reviewed Sidecar workflows and the tracked env template", () => {
    expect(isProtectedPath(".github/workflows/sidecar.yml")).toBe(false);
    expect(isProtectedPath(".github/workflows/sidecar-pr.yml")).toBe(false);
    expect(isProtectedPath(".github/workflows/ci.yml")).toBe(true);
    expect(isProtectedPath(".env.example")).toBe(false);
    expect(isProtectedPath(".env")).toBe(true);
    expect(isProtectedPath(".env.local")).toBe(true);
    expect(isProtectedPath(".env.production")).toBe(true);
    expect(isProtectedPath(".env.example", [".env*"])).toBe(true);
    expect(
      isProtectedPath(".github/workflows/sidecar.yml", [".github/workflows/**"]),
    ).toBe(true);
  });

  it("runs the oracle for a new approved Sidecar workflow file", async () => {
    const repoPath = createTempDir("sidecar-blast-radius-workflow-");
    try {
      execFileSync("git", ["init", "--quiet"], { cwd: repoPath });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Sidecar test",
          "-c",
          "user.email=sidecar-test@example.invalid",
          "commit",
          "--allow-empty",
          "--quiet",
          "-m",
          "baseline",
        ],
        { cwd: repoPath },
      );
      writeRepoFile(repoPath, ".github/workflows/sidecar.yml", "name: Sidecar Verify\n");

      const result = await runBlastRadiusOracle(repoPath);

      expect(result.passed).toBe(true);
    } finally {
      cleanupTempDir(repoPath);
    }
  });

  it("allows only the reviewed demo GIF binary", () => {
    const allowed = evaluateBlastRadius(
      stats([{ path: "docs/assets/sidecar-demo.gif", linesAdded: 0, binary: true }]),
    );
    expect(allowed.passed).toBe(true);

    const rejected = evaluateBlastRadius(
      stats([
        { path: "docs/assets/sidecar-demo.gif", linesAdded: 0, binary: true },
        { path: "docs/assets/other.gif", linesAdded: 0, binary: true },
      ]),
    );
    expect(rejected.passed).toBe(false);
    expect(rejected.reasons.join(" ")).toContain(
      "Binary files changed: docs/assets/other.gif",
    );
    expect(rejected.reasons.join(" ")).not.toContain("sidecar-demo.gif");
  });

  it("allows normal source paths and supports custom limits", () => {
    const evaluation = evaluateBlastRadius(
      stats([
        { path: "src/a.ts", linesAdded: 3 },
        { path: "src/b.ts", linesAdded: 3 },
      ]),
      { maxFilesChanged: 2, maxLinesChanged: 5 },
    );

    expect(isProtectedPath("src/a.ts")).toBe(false);
    expect(evaluation.passed).toBe(false);
    expect(evaluation.reasons.join(" ")).toContain(
      "Lines changed 6 exceeds limit 5",
    );
  });

  it("runs the blast radius oracle against a git repo and reports pass/fail", async () => {
    const repoPath = await createGitRepo();
    writeRepoFile(repoPath, "src/a.ts", "export const a = 2;\n");

    const passed = await runBlastRadiusOracle(repoPath);

    expect(passed.gate).toBe("blast_radius");
    expect(passed.passed).toBe(true);
    expect(passed.status).toBe("pass");
    expect(passed.summary).toContain("Within blast-radius limits");
    expect(passed.details).toContain("Files changed: 1 (limit 2)");

    writeRepoFile(repoPath, ".env.local", "SECRET=1\n");
    const failed = await runBlastRadiusOracle(repoPath, { maxLinesChanged: 0 });

    expect(failed.gate).toBe("blast_radius");
    expect(failed.passed).toBe(false);
    expect(failed.status).toBe("fail");
    expect(failed.summary).toContain("Blast-radius violation");
    expect(failed.details).toContain("Protected paths touched: .env.local");
  });
});
