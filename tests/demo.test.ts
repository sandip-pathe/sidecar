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
});
