import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  commandOnPath,
  createReadlinePromptSession,
  runInitWizard,
  type PromptSession,
} from "../src/onboarding.js";
import {
  SHIFT_CONFIG_RELATIVE_PATH,
  readShiftConfig,
  writeShiftConfig,
} from "../src/shiftConfig.js";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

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

function fakeSession(answers: string[]): PromptSession & {
  asked: string[];
} {
  const queue = [...answers];
  const asked: string[] = [];

  return {
    asked,
    prompt: async (question) => {
      asked.push(question);
      const next = queue.shift();
      if (next === undefined) {
        throw new Error(`Unexpected prompt: ${question}`);
      }
      return next;
    },
    close: () => {},
  };
}

describe("createReadlinePromptSession", () => {
  it("returns trimmed input and falls back to the default", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const session = createReadlinePromptSession(input, output);

    const defaultAnswer = session.prompt("Window hours", "6");
    input.write("\n");
    expect(await defaultAnswer).toBe("6");

    const customAnswer = session.prompt("Worker", "tirion");
    input.write("  api  \n");
    expect(await customAnswer).toBe("api");

    session.close();
  });
});

describe("commandOnPath", () => {
  it("uses TIRION_BIN as an override for tirion and checks it exists", () => {
    const repoPath = tempRepo("sidecar-onboarding-bin-");
    const binary = join(repoPath, "tirion.cmd");
    writeFileSync(binary, "", "utf8");

    expect(commandOnPath("tirion", { TIRION_BIN: binary })).toBe(true);
    expect(
      commandOnPath("tirion", { TIRION_BIN: join(repoPath, "missing.cmd") }),
    ).toBe(false);
  });

  it("falls back to PATH lookup when TIRION_BIN is not set", () => {
    // node is guaranteed to be on PATH in the test environment.
    expect(commandOnPath("node", process.env)).toBe(true);
    expect(
      commandOnPath("sidecar-definitely-not-a-real-command-xyz", process.env),
    ).toBe(false);
  });
});

describe("runInitWizard non-interactive (--yes / agent / CI)", () => {
  it("keeps night runs unconfigured by default in non-interactive mode", async () => {
    const repoPath = tempRepo("sidecar-onboarding-defaults-");

    const result = await runInitWizard({
      repoPath,
      interactive: false,
      tirionDetected: true,
    });

    expect(result.plan).toEqual({
      maxWindowHours: 6,
      maxBudgetUsd: 5,
      reserveUsd: 0.2,
      worker: "tirion",
      sonar: false,
    });
    expect(result.usedDefaultsOnly).toBe(false);
    expect(result.interactive).toBe(false);
    expect(result.nightConfigured).toBe(false);
    expect(result.shiftConfigWritten).toBe(false);
    expect(result.created).not.toContain(SHIFT_CONFIG_RELATIVE_PATH);
    expect(readShiftConfig(repoPath)).toBeNull();
  });

  it("persists explicit flags and reports they were used", async () => {
    const repoPath = tempRepo("sidecar-onboarding-flags-");

    const result = await runInitWizard({
      repoPath,
      interactive: false,
      hours: 4,
      maxCostUsd: 3,
      reserveUsd: 0.25,
      worker: "api",
      sonar: true,
      webhookUrl: "https://hooks.example/abc",
      tirionDetected: false,
    });

    expect(result.usedDefaultsOnly).toBe(false);
    expect(result.nightConfigured).toBe(true);
    expect(result.plan).toEqual({
      maxWindowHours: 4,
      maxBudgetUsd: 3,
      reserveUsd: 0.25,
      worker: "api",
      sonar: true,
      webhookUrl: "https://hooks.example/abc",
    });
    expect(readShiftConfig(repoPath)).toEqual(result.plan);
  });

  it("keeps previously saved answers when re-run without flags", async () => {
    const repoPath = tempRepo("sidecar-onboarding-idempotent-");
    const saved = {
      maxWindowHours: 7,
      maxBudgetUsd: 9,
      reserveUsd: 0.3,
      worker: "api" as const,
      sonar: true,
      webhookUrl: "https://hooks.example/saved",
    };
    writeShiftConfig(repoPath, saved);

    const result = await runInitWizard({
      repoPath,
      interactive: false,
      tirionDetected: true,
    });

    expect(result.plan).toEqual(saved);
    expect(result.usedDefaultsOnly).toBe(false);
    expect(result.shiftConfigWritten).toBe(false);
    expect(result.skipped).toContain(SHIFT_CONFIG_RELATIVE_PATH);
    expect(readShiftConfig(repoPath)).toEqual(saved);
  });

  it("never clobbers an existing shift.md when no explicit input is given", async () => {
    const repoPath = tempRepo("sidecar-onboarding-preserve-");
    writeRepoFile(
      repoPath,
      SHIFT_CONFIG_RELATIVE_PATH,
      "max-window-hours: 2\nmax-budget-usd: 1\nreserve-usd: 0.1\nworker: tirion\nsonar: disabled\n",
    );
    const before = readFileSync(
      join(repoPath, SHIFT_CONFIG_RELATIVE_PATH),
      "utf8",
    );

    const result = await runInitWizard({
      repoPath,
      interactive: false,
      tirionDetected: true,
    });

    expect(result.plan.maxWindowHours).toBe(2);
    expect(
      readFileSync(join(repoPath, SHIFT_CONFIG_RELATIVE_PATH), "utf8"),
    ).toBe(before);
  });
});

describe("runInitWizard interactive", () => {
  it("asks every question and persists the typed answers", async () => {
    const repoPath = tempRepo("sidecar-onboarding-interactive-");
    const session = fakeSession(["yes", "4", "3", "0.25", "api", "https://hooks.example/x"]);

    const result = await runInitWizard({
      repoPath,
      interactive: true,
      promptSession: session,
      tirionDetected: true,
    });

    expect(session.asked).toHaveLength(6);
    expect(session.asked[0]).toContain("optional model-assisted night runs");
    expect(session.asked[1]).toContain("Max window in hours");
    expect(session.asked[2]).toContain("Max budget in USD");
    expect(session.asked[3]).toContain("Reserve for your own session");
    expect(session.asked[4]).toContain("Coding worker");
    expect(session.asked[5]).toContain("webhook URL");

    expect(result.plan).toEqual({
      maxWindowHours: 4,
      maxBudgetUsd: 3,
      reserveUsd: 0.25,
      worker: "api",
      sonar: false,
      webhookUrl: "https://hooks.example/x",
    });
    expect(readShiftConfig(repoPath)).toEqual(result.plan);
    expect(result.shiftConfigWritten).toBe(true);
    expect(result.nightConfigured).toBe(true);
  });

  it("does not re-ask questions already answered by flags", async () => {
    const repoPath = tempRepo("sidecar-onboarding-mixed-");
    const session = fakeSession(["api", ""]);

    const result = await runInitWizard({
      repoPath,
      interactive: true,
      hours: 4,
      maxCostUsd: 2,
      reserveUsd: 0.5,
      promptSession: session,
      tirionDetected: true,
    });

    expect(session.asked).toHaveLength(2);
    expect(result.plan).toEqual({
      maxWindowHours: 4,
      maxBudgetUsd: 2,
      reserveUsd: 0.5,
      worker: "api",
      sonar: false,
    });
  });

  it("re-prompts on invalid answers and accepts the corrected value", async () => {
    const repoPath = tempRepo("sidecar-onboarding-retry-");
    const session = fakeSession([
      "yes",
      "zero",
      "5",
      "3",
      "0.2",
      "robot",
      "tirion",
      "",
    ]);

    const result = await runInitWizard({
      repoPath,
      interactive: true,
      promptSession: session,
      tirionDetected: true,
    });

    expect(result.plan.maxWindowHours).toBe(5);
    expect(result.plan.worker).toBe("tirion");
    expect(result.plan.sonar).toBe(false);
    expect(session.asked.length).toBe(8);
    expect(session.asked[2]).toContain("max window hours must be a positive number");
  });

  it("fails loudly after three invalid answers instead of silently ignoring input", async () => {
    const repoPath = tempRepo("sidecar-onboarding-invalid-");
    const session = fakeSession(["zero", "-1", "nope"]);

    await expect(
      runInitWizard({
        repoPath,
        interactive: true,
        promptSession: session,
        tirionDetected: true,
      }),
    ).rejects.toThrow(/No valid answer after 3 attempts/);

    expect(readShiftConfig(repoPath)).toBeNull();
  });

  it("omits webhookUrl when the user leaves it blank", async () => {
    const repoPath = tempRepo("sidecar-onboarding-nowebhook-");
    const session = fakeSession(["yes", "6", "5", "0.2", "tirion", ""]);

    const result = await runInitWizard({
      repoPath,
      interactive: true,
      promptSession: session,
      tirionDetected: true,
    });

    expect(result.plan.webhookUrl).toBeUndefined();
    expect(readShiftConfig(repoPath)?.webhookUrl).toBeUndefined();
  });
});
