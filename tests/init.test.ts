import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runInit, SIDECAR_AGENTS_MARKER } from "../src/init.js";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

const temporaryDirs: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirs.splice(0)) {
    cleanupTempDir(directory);
  }
});

describe("sidecar init", () => {
  it("creates safe config defaults, workflow, and appends to an existing AGENTS.md", () => {
    const repoPath = createTempDir("sidecar-init-");
    temporaryDirs.push(repoPath);
    writeRepoFile(
      repoPath,
      "AGENTS.md",
      "# My agents\n\nKeep my custom rules.\n",
    );

    const result = runInit({ repoPath });

    expect(result.created).toEqual(
      expect.arrayContaining([
        ".sidecar/config/apply.md",
        ".sidecar/config/approve.md",
        ".sidecar/config/merge.md",
        ".sidecar/config/risk.md",
        ".github/workflows/sidecar-pr.yml",
      ]),
    );
    expect(result.agentsUpdated).toBe(true);
    expect(result.agentsCreated).toBe(false);

    const agents = readFileSync(join(repoPath, "AGENTS.md"), "utf8");
    expect(agents).toContain("Keep my custom rules.");
    expect(agents).toContain(SIDECAR_AGENTS_MARKER);
    expect(agents).toContain("## Verify with Sidecar");
    expect(agents).toContain(
      "npx -y @sandip-pathe/sidecar verify --repo . --json",
    );

    const mergePolicy = readFileSync(
      join(repoPath, ".sidecar/config/merge.md"),
      "utf8",
    );
    expect(mergePolicy).toContain("auto-merge: disabled");
    expect(existsSync(join(repoPath, ".github/workflows/sidecar-pr.yml"))).toBe(
      true,
    );
  });

  it("creates AGENTS.md when absent and is idempotent on rerun", () => {
    const repoPath = createTempDir("sidecar-init-idempotent-");
    temporaryDirs.push(repoPath);

    const first = runInit({ repoPath });

    expect(first.agentsCreated).toBe(true);
    expect(first.created).toContain("AGENTS.md");

    const agentsAfterFirst = readFileSync(
      join(repoPath, "AGENTS.md"),
      "utf8",
    );
    const second = runInit({ repoPath });

    expect(second.created).toEqual([]);
    expect(second.agentsUpdated).toBe(false);
    expect(second.skipped).toContain("AGENTS.md");
    expect(readFileSync(join(repoPath, "AGENTS.md"), "utf8")).toBe(
      agentsAfterFirst,
    );
  });

  it("never overwrites existing config or workflow files", () => {
    const repoPath = createTempDir("sidecar-init-existing-");
    temporaryDirs.push(repoPath);
    writeRepoFile(repoPath, ".sidecar/config/merge.md", "custom merge\n");
    writeRepoFile(
      repoPath,
      ".github/workflows/sidecar-pr.yml",
      "custom workflow\n",
    );

    const result = runInit({ repoPath });

    expect(readFileSync(join(repoPath, ".sidecar/config/merge.md"), "utf8")).toBe(
      "custom merge\n",
    );
    expect(
      readFileSync(join(repoPath, ".github/workflows/sidecar-pr.yml"), "utf8"),
    ).toBe("custom workflow\n");
    expect(result.skipped).toContain(".sidecar/config/merge.md");
    expect(result.skipped).toContain(".github/workflows/sidecar-pr.yml");
  });
});
