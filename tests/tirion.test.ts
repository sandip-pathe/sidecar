import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildTirionPrompt,
  buildWorkerEnv,
  runTirionWorker,
} from "../src/tirion.js";
import type { IssueItem } from "../src/types.js";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

const temporaryDirs: string[] = [];
const originalSonarToken = process.env.SONAR_TOKEN;
const originalOpenAiKey = process.env.OPENAI_API_KEY;

function createTempRoot(): string {
  const root = createTempDir("sidecar-tirion-");
  temporaryDirs.push(root);
  return root;
}

function writeFixture(root: string): string {
  const fixturePath = join(root, "fake-tirion.mjs");
  writeRepoFile(
    root,
    "fake-tirion.mjs",
    [
      "const args = process.argv.slice(2);",
      "const promptIndex = args.indexOf('--prompt');",
      "const prompt = promptIndex >= 0 ? args[promptIndex + 1] : '';",
      "const payload = {",
      "  args,",
      "  prompt,",
      "  sonarToken: process.env.SONAR_TOKEN ?? 'missing',",
      "  openaiKey: process.env.OPENAI_API_KEY ?? 'missing'",
      "};",
      "if (prompt.includes('__FAIL__')) {",
      "  console.error('fixture failure');",
      "  process.exit(7);",
      "}",
      "if (prompt.includes('__HANG__')) {",
      "  setInterval(() => {}, 1000);",
      "} else {",
      "  console.log(JSON.stringify(payload));",
      "}",
      "",
    ].join("\n"),
  );
  return fixturePath;
}

afterEach(() => {
  process.env.SONAR_TOKEN = originalSonarToken;
  process.env.OPENAI_API_KEY = originalOpenAiKey;

  if (originalSonarToken === undefined) {
    delete process.env.SONAR_TOKEN;
  }
  if (originalOpenAiKey === undefined) {
    delete process.env.OPENAI_API_KEY;
  }

  for (const directory of temporaryDirs.splice(0)) {
    cleanupTempDir(directory);
  }
});

describe("Tirion worker wrapper", () => {
  it("runs tirion --prompt safely, captures output, and scrubs unrelated secrets", async () => {
    const root = createTempRoot();
    const fixturePath = writeFixture(root);
    process.env.SONAR_TOKEN = "sonar-secret-must-not-leak";
    process.env.OPENAI_API_KEY = "test-openai-key";
    const prompt = "Fix issue issue-1\nKeep CRLF and tests green";
    const result = await runTirionWorker({
      repoPath: root,
      prompt,
      binary: process.execPath,
      argsPrefix: [fixturePath],
      timeoutMs: 5_000,
    });

    expect(result.status).toBe("succeeded");
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.workerMode).toBe("tirion");
    expect(result.command).toBe(process.execPath);
    const parsed = JSON.parse(result.stdout) as {
      args: string[];
      prompt: string;
      sonarToken: string;
      openaiKey: string;
    };
    expect(parsed.args).toEqual([
      "--mode",
      "build",
      "--access",
      "workspace",
      "--prompt-permission-mode",
      "auto-approve-ask",
      "--no-memory-auto-save",
      "--ephemeral",
      "--prompt",
      prompt,
    ]);
    expect(parsed.prompt).toBe(prompt);
    expect(parsed.sonarToken).toBe("missing");
    expect(parsed.openaiKey).toBe("test-openai-key");
  });

  it("returns failed status and exit code for a non-zero Tirion exit", async () => {
    const root = createTempRoot();
    const fixturePath = writeFixture(root);
    const result = await runTirionWorker({
      repoPath: root,
      prompt: "Trigger __FAIL__",
      binary: process.execPath,
      argsPrefix: [fixturePath],
      timeoutMs: 5_000,
    });

    expect(result.status).toBe("failed");
    expect(result.exitCode).toBe(7);
    expect(result.stderr).toContain("fixture failure");
  });

  it("kills a hung Tirion worker at the configured timeout", async () => {
    const root = createTempRoot();
    const fixturePath = writeFixture(root);
    const result = await runTirionWorker({
      repoPath: root,
      prompt: "Trigger __HANG__",
      binary: process.execPath,
      argsPrefix: [fixturePath],
      timeoutMs: 120,
    });

    expect(result.status).toBe("timed_out");
    expect(result.timedOut).toBe(true);
    expect(result.durationMs).toBeGreaterThanOrEqual(80);
  });

  it("cancels a hung Tirion worker promptly when the shift stops", async () => {
    const root = createTempRoot();
    const fixturePath = writeFixture(root);
    const controller = new AbortController();
    const startedAt = Date.now();
    setTimeout(() => controller.abort(), 60);
    const result = await runTirionWorker({
      repoPath: root,
      prompt: "Trigger __HANG__",
      binary: process.execPath,
      argsPrefix: [fixturePath],
      timeoutMs: 10_000,
      signal: controller.signal,
    });

    expect(result.status).toBe("failed");
    expect(result.timedOut).toBe(false);
    expect(result.error).toContain("canceled");
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it("uses the CI-only API fallback and reports an unavailable worker without one", async () => {
    const root = createTempRoot();
    const fallback = await runTirionWorker({
      repoPath: root,
      prompt: "Fix",
      workerMode: "api",
      apiFallback: async () => ({
        stdout: "api fix applied",
        stderr: "",
        exitCode: 0,
        durationMs: 4,
      }),
    });
    const missing = await runTirionWorker({
      repoPath: root,
      prompt: "Fix",
      workerMode: "api",
    });

    expect(fallback.workerMode).toBe("api");
    expect(fallback.status).toBe("succeeded");
    expect(fallback.stdout).toBe("api fix applied");
    expect(missing.status).toBe("unavailable");
    expect(missing.error).toContain("no API worker is configured");
  });

  it("builds a structured prompt with issue context, constraints, and redacted secrets", () => {
    const root = createTempRoot();
    writeRepoFile(
      root,
      "src/target.ts",
      "const token = \"fw_secret_prompt_key\";\r\n// TODO: fix\r\nexport const value = 1;\r\n",
    );
    const issue: IssueItem = {
      id: "slop-target-1",
      filePath: "src/target.ts",
      line: 2,
      category: "slop",
      ruleId: "todo_fixme_stub",
      message: "TODO marker",
      status: "pending",
      source: "local",
    };
    const prompt = buildTirionPrompt({
      issue,
      repoPath: root,
      maxFilesChanged: 2,
      maxLinesChanged: 60,
    });

    expect(prompt).toContain("SIDECAR STRUCTURED ISSUE");
    expect(prompt).toContain("id: slop-target-1");
    expect(prompt).toContain("sidecar/slop-target-1");
    expect(prompt).toContain("Never add @ts-ignore");
    expect(prompt).toContain("Preserve existing line endings");
    expect(prompt).toContain("Do not use npx on Windows");
    expect(prompt).toContain("src/target.ts");
    expect(prompt).toContain("[REDACTED]");
    expect(prompt).not.toContain("fw_secret_prompt_key");
  });

  it("only passes whitelisted environment variables to the worker", () => {
    const env = buildWorkerEnv(
      { OPENAI_API_KEY: "test-key" },
      {
        PATH: "C:/bin",
        OPENAI_API_KEY: "test-key",
        SONAR_TOKEN: "sonar-secret",
        GITHUB_TOKEN: "github-secret",
      },
    );

    expect(env.PATH).toBe("C:/bin");
    expect(env.OPENAI_API_KEY).toBe("test-key");
    expect(env.SONAR_TOKEN).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
  });

  it("resolves a Windows .cmd shim when TIRION_BIN has no extension", async () => {
    if (process.platform !== "win32") {
      expect(process.platform).not.toBe("win32");
      return;
    }

    const root = createTempRoot();
    writeRepoFile(
      root,
      "fake-tirion.cmd",
      "@echo off\r\necho {\"ok\":true}\r\n",
    );
    const result = await runTirionWorker({
      repoPath: root,
      prompt: "fix",
      binary: join(root, "fake-tirion"),
      timeoutMs: 5_000,
    });

    expect(result.status).toBe("succeeded");
    expect(result.stdout).toContain("\"ok\":true");
  });
});
