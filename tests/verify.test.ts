import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";
import { resolveVerifyBaseRef, runVerify } from "../src/verify.js";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

const temporaryDirs: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirs.splice(0)) {
    cleanupTempDir(directory);
  }
});

async function initRepo(prefix: string, withScripts: boolean): Promise<string> {
  const repoPath = createTempDir(prefix);
  temporaryDirs.push(repoPath);
  await execa("git", ["init", "-b", "main"], { cwd: repoPath });
  await execa("git", ["config", "user.email", "test@example.com"], {
    cwd: repoPath,
  });
  await execa("git", ["config", "user.name", "Test User"], { cwd: repoPath });
  writeRepoFile(repoPath, "README.md", "# verify fixture\n");

  if (withScripts) {
    writeRepoFile(repoPath, "ok.mjs", "process.exit(0);\n");
    writeRepoFile(
      repoPath,
      "package.json",
      JSON.stringify({
        name: "verify-fixture",
        private: true,
        scripts: {
          typecheck: "node ok.mjs",
          lint: "node ok.mjs",
          test: "node ok.mjs",
        },
      }),
    );
  }

  await execa("git", ["add", "."], { cwd: repoPath });
  await execa("git", ["commit", "-m", "initial"], { cwd: repoPath });
  return repoPath;
}

describe("resolveVerifyBaseRef", () => {
  it("returns a trimmed override when provided", async () => {
    const repoPath = await initRepo("sidecar-verify-base-override-", false);

    const baseRef = await resolveVerifyBaseRef(repoPath, "  origin/develop  ");

    expect(baseRef).toBe("origin/develop");
  });

  it("falls back to the local main branch when no override is given", async () => {
    const repoPath = await initRepo("sidecar-verify-base-main-", false);

    const baseRef = await resolveVerifyBaseRef(repoPath);

    expect(baseRef).toBe("main");
  });

  it("falls back to HEAD when no candidate ref exists", async () => {
    const repoPath = createTempDir("sidecar-verify-base-none-");
    temporaryDirs.push(repoPath);

    const baseRef = await resolveVerifyBaseRef(repoPath);

    expect(baseRef).toBe("HEAD");
  });
});

describe("sidecar verify", () => {
  it("prefers an explicit base ref and resolves main by default", async () => {
    const repoPath = await initRepo("sidecar-verify-base-ref-", false);

    const explicit = await resolveVerifyBaseRef(repoPath, " main ");
    expect(explicit).toBe("main");

    const fallback = await resolveVerifyBaseRef(repoPath);
    expect(fallback).toBe("main");
  });

  it("returns exit code 0 when all five oracles pass", async () => {
    const repoPath = await initRepo("sidecar-verify-pass-", true);
    writeRepoFile(repoPath, "src/app.ts", "export const value = 1;\n");

    const result = await runVerify({ repoPath, baseRef: "main" });

    expect(result.exitCode).toBe(0);
    expect(result.status).toBe("verified");
    expect(result.verified).toBe(true);
    expect(result.oracles).toHaveLength(5);
    expect(result.oracles.every((oracle) => oracle.passed)).toBe(true);
    expect(result.changedFiles).toContain("src/app.ts");
  });

  it("returns exit code 1 when slop blocks the diff", async () => {
    const repoPath = await initRepo("sidecar-verify-blocked-", true);
    writeRepoFile(
      repoPath,
      "src/app.ts",
      "// @ts-ignore\nexport const value = 1;\n",
    );

    const result = await runVerify({ repoPath, baseRef: "main" });

    expect(result.exitCode).toBe(1);
    expect(result.status).toBe("blocked");
    expect(result.verified).toBe(false);
    expect(result.slopFindings.some((finding) => finding.ruleId === "ts_ignore")).toBe(
      true,
    );
  });

  it("returns exit code 2 on infrastructure errors", async () => {
    const repoPath = await initRepo("sidecar-verify-infra-", false);
    writeRepoFile(repoPath, "src/app.ts", "export const value = 1;\n");

    const result = await runVerify({ repoPath, baseRef: "main" });

    expect(result.exitCode).toBe(2);
    expect(result.status).toBe("infra_error");
    expect(result.verified).toBe(false);
  });

  it("returns exit code 2 when an oracle times out", async () => {
    const repoPath = await initRepo("sidecar-verify-timeout-", true);
    writeRepoFile(repoPath, "src/app.ts", "export const value = 1;\n");
    writeRepoFile(repoPath, "ok.mjs", "setTimeout(() => process.exit(0), 5000);\n");

    const result = await runVerify({
      repoPath,
      baseRef: "main",
      timeoutMs: 1000,
    });

    expect(result.exitCode).toBe(2);
    expect(result.status).toBe("infra_error");
    expect(result.oracles.some((oracle) => oracle.status === "timeout")).toBe(
      true,
    );
  });

  it("exposes the strict exit code and JSON verdict from the CLI", async () => {
    const repoPath = await initRepo("sidecar-verify-cli-", true);
    writeRepoFile(
      repoPath,
      "src/app.ts",
      "// @ts-ignore\nexport const value = 1;\n",
    );
    const npx = process.platform === "win32" ? "npx.cmd" : "npx";
    const run = await execa(
      npx,
      [
        "tsx",
        "src/cli.ts",
        "verify",
        "--repo",
        repoPath,
        "--base-ref",
        "main",
        "--json",
      ],
      {
        cwd: process.cwd(),
        reject: false,
        timeout: 30_000,
      },
    );
    const parsed = JSON.parse(run.stdout) as {
      exitCode: number;
      status: string;
      oracles: unknown[];
    };

    expect(run.exitCode).toBe(1);
    expect(parsed.exitCode).toBe(1);
    expect(parsed.status).toBe("blocked");
    expect(parsed.oracles).toHaveLength(5);
  }, 60_000);
});
