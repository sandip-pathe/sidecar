import { execa } from "execa";
import { readdirSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { runSidecarDemo } from "../src/demo.js";
import { cleanupTempDir, createTempDir } from "./helpers.js";

const temporaryDirectories: string[] = [];
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    cleanupTempDir(directory);
  }
});

describe("sidecar demo", () => {
  it("catches the bundled deterministic issue and cleans its temporary repo", async () => {
    const tempRoot = createTempDir("sidecar-demo-test-");
    temporaryDirectories.push(tempRoot);
    const result = await runSidecarDemo(tempRoot);
    expect(result.caught).toBe(true);
    expect(result.finding?.message).toContain("swallows errors");
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  it("runs as a keyless CLI command and exits successfully", async () => {
    const npx = process.platform === "win32" ? "npx.cmd" : "npx";
    const run = await execa(npx, ["tsx", "src/cli.ts", "demo"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        OPENAI_API_KEY: "",
        OPENAI_BASE_URL: "",
        FIREWORKS_API_KEY: "",
      },
      reject: false,
      timeout: 30_000,
    });

    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("Empty catch block swallows errors without handling");
  }, 60_000);
});
