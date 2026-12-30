import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";
import {
  GOVERNANCE_POLICY_FILES,
  loadGovernancePolicyFromDefaultBranch,
  loadInstructionFiles,
  parsePolicyDirectives,
  policyAllowsAutoMerge,
  renderUntrustedInstructions,
} from "../src/policy.js";
import type { GovernancePolicyBundle, GitFileReader } from "../src/policy.js";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

const temporaryDirs: string[] = [];

function createTempRoot(): string {
  const root = createTempDir("sidecar-policy-");
  temporaryDirs.push(root);
  return root;
}

async function createGitRepo(): Promise<string> {
  const repoPath = createTempRoot();

  await execa("git", ["init", "-b", "main"], { cwd: repoPath });
  await execa("git", ["config", "user.email", "sidecar@example.com"], {
    cwd: repoPath,
  });
  await execa("git", ["config", "user.name", "Sidecar Test"], {
    cwd: repoPath,
  });

  return repoPath;
}

afterEach(() => {
  for (const directory of temporaryDirs.splice(0)) {
    cleanupTempDir(directory);
  }
});

describe("policy loading", () => {
  it("loads governance policy from main, never from the PR head branch", async () => {
    const repoPath = await createGitRepo();

    for (const file of GOVERNANCE_POLICY_FILES) {
      writeRepoFile(
        repoPath,
        `.sidecar/config/${file}`,
        `main policy for ${file}\n`,
      );
    }
    await execa("git", ["add", "."], { cwd: repoPath });
    await execa("git", ["commit", "-m", "initial"], { cwd: repoPath });
    await execa("git", ["switch", "-c", "feature"], { cwd: repoPath });

    for (const file of GOVERNANCE_POLICY_FILES) {
      writeRepoFile(
        repoPath,
        `.sidecar/config/${file}`,
        `untrusted PR policy for ${file}\n`,
      );
    }

    const policy = await loadGovernancePolicyFromDefaultBranch({
      repoPath,
      defaultBranch: "main",
    });

    expect(policy.files).toHaveLength(GOVERNANCE_POLICY_FILES.length);
    expect(policy.missingFiles).toHaveLength(0);
    expect(policy.files.every((file) => file.sourceRef === "main")).toBe(true);
    expect(
      policy.files.every((file) => file.content.includes("main policy")),
    ).toBe(true);
    expect(
      policy.files.some((file) => file.content.includes("untrusted PR")),
    ).toBe(false);
  });

  it("falls back from main to origin/main without reading the working tree", async () => {
    const requestedRefs: string[] = [];
    const reader: GitFileReader = {
      async read(ref, filePath) {
        requestedRefs.push(`${ref}:${filePath}`);
        return ref === "origin/main" ? "fallback policy\n" : null;
      },
    };

    const policy = await loadGovernancePolicyFromDefaultBranch({
      repoPath: "D:/unused",
      defaultBranch: "main",
      reader,
    });
    const applyPolicy = policy.files.find((file) => file.name === "apply.md");

    expect(applyPolicy?.sourceRef).toBe("origin/main");
    expect(applyPolicy?.content).toBe("fallback policy\n");
    expect(requestedRefs[0]).toBe("main:.sidecar/config/apply.md");
    expect(requestedRefs[1]).toBe(
      "origin/main:.sidecar/config/apply.md",
    );
  });

  it("loads recursive @path includes with cycle protection", () => {
    const repoPath = createTempRoot();

    writeRepoFile(repoPath, "AGENTS.md", "@docs/a.md\n");
    writeRepoFile(repoPath, "docs/a.md", "@docs/b.md\n");
    writeRepoFile(repoPath, "docs/b.md", "@docs/a.md\n");

    const bundle = loadInstructionFiles({ repoPath });
    const paths = bundle.files.map((file) => file.path);

    expect(paths).toEqual(["AGENTS.md", "docs/a.md", "docs/b.md"]);
    expect(bundle.untrusted).toBe(true);
  });

  it("renders untrusted instructions with file markers and trims content", () => {
    const rendered = renderUntrustedInstructions({
      files: [
        {
          path: "AGENTS.md",
          content: "  Follow repo rules.  \n",
          includes: [],
          missingIncludes: [],
        },
        {
          path: ".cursor/rules/style.md",
          content: "Use tabs.\n",
          includes: [],
          missingIncludes: [],
        },
      ],
      untrusted: true,
    });

    expect(rendered).toBe(
      "<!-- untrusted repository instruction: AGENTS.md -->\nFollow repo rules.\n\n<!-- untrusted repository instruction: .cursor/rules/style.md -->\nUse tabs.",
    );
    expect(renderUntrustedInstructions({ files: [], untrusted: true })).toBe(
      "",
    );
  });

  it("rejects include paths that escape the repository", () => {
    const repoPath = createTempRoot();

    writeRepoFile(repoPath, "AGENTS.md", "@../outside.md\n");

    const bundle = loadInstructionFiles({ repoPath });

    expect(bundle.files).toHaveLength(1);
    expect(bundle.files[0]?.missingIncludes).toContain("../outside.md");
  });

  it("parses merge policy and conservatively controls auto-merge", () => {
    const createPolicy = (content: string): GovernancePolicyBundle => ({
      defaultBranch: "main",
      files: [
        {
          name: "merge.md",
          path: ".sidecar/config/merge.md",
          content,
          sourceRef: "main",
        },
      ],
      missingFiles: [],
    });

    expect(parsePolicyDirectives("auto-merge: allow")).toEqual({
      "auto-merge": "allow",
    });
    expect(policyAllowsAutoMerge(createPolicy("auto-merge: allow"))).toBe(
      true,
    );
    expect(policyAllowsAutoMerge(createPolicy("auto-merge: disabled"))).toBe(
      false,
    );
    expect(policyAllowsAutoMerge(createPolicy("# no directives"))).toBe(true);
    expect(
      policyAllowsAutoMerge({
        defaultBranch: "main",
        files: [],
        missingFiles: [".sidecar/config/merge.md"],
      }),
    ).toBe(false);
  });
});
