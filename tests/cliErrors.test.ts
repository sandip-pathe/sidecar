import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { execa } from "execa";
import { describe, expect, it } from "vitest";
import {
  getCliErrorHints,
  getVerifyOracleHints,
  redactCliDiagnostic,
  writeVerboseDiagnostic,
} from "../src/cliDiagnostics.js";
import { cleanupTempDir, createTempDir } from "./helpers.js";

describe("CLI verbose diagnostics", () => {
  it("writes only safe metadata, not the error message", () => {
    const cwd = createTempDir("sidecar-cli-log-");
    try {
      expect(writeVerboseDiagnostic(new Error("API key must stay private"), "init", 2, cwd, true)).toBe(true);
      const log = readFileSync(join(cwd, ".sidecar", "logs", "sidecar.log"), "utf8");
      const record = JSON.parse(log.trim()) as Record<string, unknown>;
      expect(Object.keys(record).sort()).toEqual(["command", "errorClass", "exitStatus", "timestamp"]);
      expect(record.command).toBe("init");
      expect(record.exitStatus).toBe(2);
      expect(log).not.toContain("API key must stay private");
    } finally {
      cleanupTempDir(cwd);
    }
  });

  it("suggests Git setup or cleanup only when the command needs it", () => {
    expect(getCliErrorHints(new Error("not a git repository"), "verify").join(" ")).toContain("git -C <path> init");
    expect(getCliErrorHints(new Error("dirty working tree"), "run").join(" ")).toContain("git stash push");
    expect(getCliErrorHints(new Error("dirty working tree"), "verify")).toEqual([]);
  });

  it("suggests key, timeout, and unsupported-runner remedies", () => {
    expect(getCliErrorHints(new Error("FIREWORKS_API_KEY is required"), "run").join(" ")).toContain("FIREWORKS_API_KEY");
    expect(getCliErrorHints(new Error("Request timed out"), "review").join(" ")).toContain("Check network");
    expect(getCliErrorHints(new Error("Unsupported language"), "verify").join(" ")).toContain("--test-cmd");
  });

  it("redacts error text and gives verify-specific runner guidance", () => {
    expect(redactCliDiagnostic("OPENAI_API_KEY=private sk-demo-secret")).not.toContain("private");
    const hints = getVerifyOracleHints([
      { gate: "tests", status: "skipped_no_runner" },
      { gate: "typecheck", status: "timeout" },
    ]).join(" ");
    expect(hints).toContain("--test-cmd");
    expect(hints).toContain("--timeout-ms 300000");
  });

  it("uses exit code 2 and redacted verbose metadata for config errors", async () => {
    const cwd = createTempDir("sidecar-cli-config-error-");
    try {
      const root = process.cwd();
      const result = await execa(
        process.execPath,
        [resolve(root, "node_modules", "tsx", "dist", "cli.mjs"), resolve(root, "src", "cli.ts"), "--verbose", "init", "--hours", "0"],
        { cwd, env: { ...process.env, OPENAI_API_KEY: "", FIREWORKS_API_KEY: "" }, reject: false, timeout: 30_000 },
      );
      const log = readFileSync(join(cwd, ".sidecar", "logs", "sidecar.log"), "utf8");
      const record = JSON.parse(log.trim()) as Record<string, unknown>;
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("--hours must be a positive number");
      expect(Object.keys(record).sort()).toEqual(["command", "errorClass", "exitStatus", "timestamp"]);
      expect(record.command).toBe("init");
      expect(record.exitStatus).toBe(2);
      expect(log).not.toContain("--hours");
    } finally {
      cleanupTempDir(cwd);
    }
  }, 30_000);

});
