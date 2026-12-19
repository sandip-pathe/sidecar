import { describe, expect, it } from "vitest";
import {
  evaluateBlastRadius,
  isProtectedPath,
} from "../src/oracles/blastRadius.js";
import type { DiffStats } from "../src/types.js";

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
});
