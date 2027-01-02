import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyPatchEdits, normalizeEditPath } from "../src/patch.js";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

const temporaryDirs: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirs.splice(0)) {
    cleanupTempDir(directory);
  }
});

describe("patch search/replace line endings", () => {
  it("matches LF search text against a CRLF file and restores CRLF on write", () => {
    const repoPath = createTempDir("sidecar-patch-crlf-");
    temporaryDirs.push(repoPath);
    const relativePath = "src/example.ts";
    writeRepoFile(
      repoPath,
      relativePath,
      "const first = 1;\r\nconst second = 2;\r\nconst third = 3;\r\n",
    );

    applyPatchEdits(repoPath, [
      {
        path: relativePath,
        search: "const second = 2;\n",
        replace: "const second = 42;\nconst extra = true;\n",
      },
    ]);

    const updated = readFileSync(join(repoPath, relativePath), "utf8");

    expect(updated).toBe(
      "const first = 1;\r\nconst second = 42;\r\nconst extra = true;\r\nconst third = 3;\r\n",
    );
    expect(updated.replace(/\r\n/g, "")).not.toContain("\n");
  });

  it("keeps LF files as LF when search text contains CRLF", () => {
    const repoPath = createTempDir("sidecar-patch-lf-");
    temporaryDirs.push(repoPath);
    const relativePath = "src/example.ts";
    writeRepoFile(
      repoPath,
      relativePath,
      "const first = 1;\nconst second = 2;\nconst third = 3;\n",
    );

    applyPatchEdits(repoPath, [
      {
        path: relativePath,
        search: "const second = 2;\r\n",
        replace: "const second = 42;\r\n",
      },
    ]);

    const updated = readFileSync(join(repoPath, relativePath), "utf8");

    expect(updated).toBe(
      "const first = 1;\nconst second = 42;\nconst third = 3;\n",
    );
    expect(updated).not.toContain("\r\n");
  });
});

describe("normalizeEditPath", () => {
  it("converts backslashes to forward slashes and trims whitespace", () => {
    expect(normalizeEditPath("  src\\nested\\file.ts  ")).toBe(
      "src/nested/file.ts",
    );
  });

  it("leaves forward-slash paths unchanged", () => {
    expect(normalizeEditPath("src/nested/file.ts")).toBe(
      "src/nested/file.ts",
    );
  });

  it("trims whitespace around a single file name", () => {
    expect(normalizeEditPath("  README.md\t")).toBe("README.md");
  });
});
