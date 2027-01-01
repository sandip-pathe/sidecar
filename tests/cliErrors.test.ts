import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeVerboseDiagnostic } from "../src/cliDiagnostics.js";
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
});
