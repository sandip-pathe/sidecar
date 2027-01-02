import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runDoctor, type DoctorCheck } from "../src/doctor.js";
import { runInit } from "../src/init.js";
import { writeShiftConfig } from "../src/shiftConfig.js";
import { cleanupTempDir, createTempDir } from "./helpers.js";

const temporaryDirs: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirs.splice(0)) {
    cleanupTempDir(directory);
  }
});

function tempRepo(prefix: string): string {
  const repoPath = createTempDir(prefix);
  temporaryDirs.push(repoPath);
  return repoPath;
}

function checkNamed(checks: DoctorCheck[], name: string): DoctorCheck {
  const check = checks.find((candidate) => candidate.name === name);
  if (check === undefined) {
    throw new Error(`Missing doctor check: ${name}`);
  }
  return check;
}

function readyRepo(prefix: string): string {
  const repoPath = tempRepo(prefix);
  runInit({ repoPath });
  writeShiftConfig(repoPath, {
    maxWindowHours: 6,
    maxBudgetUsd: 5,
    reserveUsd: 0.2,
    worker: "tirion",
    sonar: false,
    webhookUrl: "https://hooks.example/ok",
  });
  return repoPath;
}

describe("runDoctor", () => {
  it("reports ready when node, commands, keys, config, and shift are all present", () => {
    const repoPath = readyRepo("sidecar-doctor-ready-");

    const result = runDoctor({
      repoPath,
      env: { OPENAI_API_KEY: "openai-test-key" },
      nodeVersion: "22.11.0",
      commandExists: (command) => command === "gh" || command === "tirion",
    });

    expect(result.ok).toBe(true);
    expect(result.checks.every((check) => check.status === "pass")).toBe(true);
    expect(checkNamed(result.checks, "node").detail).toContain("v22.11.0");
    expect(checkNamed(result.checks, "shift").detail).toContain("window 6h");
    expect(checkNamed(result.checks, "shift").detail).toContain("worker tirion");
  });

  it("never prints secret values, only the variable names", () => {
    const repoPath = readyRepo("sidecar-doctor-secret-");
    const secret = "fw-secret-value-123";

    const result = runDoctor({
      repoPath,
      env: { FIREWORKS_API_KEY: secret },
      nodeVersion: "22.11.0",
      commandExists: (command) => command === "gh" || command === "tirion",
    });

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(secret);
    expect(checkNamed(result.checks, "keys").detail).toContain(
      "FIREWORKS_API_KEY",
    );
  });

  it("warns when no model key is set because deterministic commands stay usable", () => {
    const repoPath = readyRepo("sidecar-doctor-nokey-");

    const result = runDoctor({
      repoPath,
      env: { FIREWORKS_API_KEY: "   " },
      nodeVersion: "22.11.0",
      commandExists: (command) => command === "gh" || command === "tirion",
    });

    expect(result.ok).toBe(true);
    expect(checkNamed(result.checks, "keys").status).toBe("warn");
    expect(checkNamed(result.checks, "keys").detail).toContain("gpt-6-luna");
  });

  it("accepts OpenAI and explicitly configured Fireworks model keys", () => {
    const repoPath = readyRepo("sidecar-doctor-keys-");

    for (const name of ["OPENAI_API_KEY", "FIREWORKS_API_KEY"]) {
      const result = runDoctor({
        repoPath,
        env:
          name === "FIREWORKS_API_KEY"
            ? { FIREWORKS_API_KEY: "value", FIREWORKS_MODEL: "fw-model" }
            : { [name]: "value" },
        nodeVersion: "22.11.0",
        commandExists: (command) => command === "gh" || command === "tirion",
      });

      expect(checkNamed(result.checks, "keys").status).toBe("pass");
      expect(checkNamed(result.checks, "keys").detail).toContain(name);
    }
  });

  it("fails on node versions below 22", () => {
    const repoPath = readyRepo("sidecar-doctor-node-");

    const result = runDoctor({
      repoPath,
      env: { FIREWORKS_API_KEY: "value" },
      nodeVersion: "20.18.0",
      commandExists: (command) => command === "gh" || command === "tirion",
    });

    expect(result.ok).toBe(false);
    expect(checkNamed(result.checks, "node").status).toBe("fail");
    expect(checkNamed(result.checks, "node").detail).toContain("22+");
  });

  it("warns (but stays ok) when gh, tirion, webhook, or shift.md are missing", () => {
    const repoPath = tempRepo("sidecar-doctor-warn-");
    runInit({ repoPath });
    // Remove the default shift.md written by init to exercise the warn path.
    rmSync(join(repoPath, ".sidecar/config/shift.md"), { force: true });

    const result = runDoctor({
      repoPath,
      env: { FIREWORKS_API_KEY: "value" },
      nodeVersion: "22.11.0",
      commandExists: (command) => command === "git",
    });

    expect(result.ok).toBe(true);
    expect(checkNamed(result.checks, "gh").status).toBe("warn");
    expect(checkNamed(result.checks, "tirion").status).toBe("warn");
    expect(checkNamed(result.checks, "shift").status).toBe("warn");
    expect(checkNamed(result.checks, "webhook").status).toBe("warn");
  });

  it("fails when policy config files are missing and names them", () => {
    const repoPath = tempRepo("sidecar-doctor-noconfig-");

    const result = runDoctor({
      repoPath,
      env: { FIREWORKS_API_KEY: "value" },
      nodeVersion: "22.11.0",
      commandExists: (command) => command === "gh" || command === "tirion",
    });

    expect(result.ok).toBe(false);
    const config = checkNamed(result.checks, "config");
    expect(config.status).toBe("fail");
    expect(config.detail).toContain(".sidecar/config/merge.md");
    expect(config.detail).toContain("sidecar init");
  });

  it("accepts WEBHOOK_URL from the environment for the webhook check", () => {
    const repoPath = tempRepo("sidecar-doctor-webhook-");
    runInit({ repoPath });

    const result = runDoctor({
      repoPath,
      env: { FIREWORKS_API_KEY: "value", WEBHOOK_URL: "https://hooks.example/env" },
      nodeVersion: "22.11.0",
      commandExists: (command) => command === "gh" || command === "tirion",
    });

    expect(checkNamed(result.checks, "webhook").status).toBe("pass");
  });
});
