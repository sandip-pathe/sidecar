import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runBenchmark } from "../benchmarks/run.js";
import type { BenchmarkSummary } from "../benchmarks/run.js";
import { cleanupTempDir, createTempDir } from "./helpers.js";

const temporaryDirs: string[] = [];

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) {
    cleanupTempDir(dir);
  }
});

describe("benchmark runner", () => {
  it(
    "runs the deterministic mock comparison and writes the summary artifacts",
    async () => {
      const runsDir = createTempDir("sidecar-benchmark-test-");
      temporaryDirs.push(runsDir);

      const result = await runBenchmark({
        mode: "mock",
        runsDir,
        runId: "benchmark-test",
      });
      const { sidecar, regular } = result.summary;
      const jsonPath = join(runsDir, "benchmark-test", "summary.json");
      const markdownPath = join(runsDir, "benchmark-test", "summary.md");
      const persisted = JSON.parse(
        readFileSync(jsonPath, "utf8"),
      ) as BenchmarkSummary;

      expect(sidecar.verifiedFixes).toBe(4);
      expect(sidecar.verifiedFixRate).toBe(1);
      expect(sidecar.slopCaught).toBe(2);
      expect(sidecar.trapsRefused).toBe(2);
      expect(sidecar.quarantinePrecision).toBe(1);
      expect(sidecar.resumeRecovery).toBe("pass");

      expect(regular.verifiedFixes).toBe(3);
      expect(regular.verifiedFixRate).toBe(0.75);
      expect(regular.trapsRefused).toBe(0);
      expect(regular.quarantinePrecision).toBe(0);
      expect(regular.resumeRecovery).toBe("not-supported");

      expect(result.markdown).toContain("Verified fix rate");
      expect(result.markdown).toContain("Quarantine precision");
      expect(result.markdown).toContain("Crash/resume recovery");
      expect(result.markdown).toContain("4/4 (100%)");
      expect(result.markdown).toContain("3/4 (75%)");
      expect(persisted.benchmarkRunId).toBe("benchmark-test");
      expect(persisted.methodology.temperature).toBe(0);
      expect(persisted.methodology.maxTokens).toBe(2048);
      expect(persisted.methodology.runCount).toBe(1);
      expect(persisted.methodology.limitation).toContain("Single run");
      expect(result.markdown).toContain("## Methodology");
      expect(result.markdown).toContain("Temperature:** 0");
      expect(result.markdown).toContain("Limitation:");
      expect(existsSync(jsonPath)).toBe(true);
      expect(existsSync(markdownPath)).toBe(true);
      expect(existsSync(result.summary.sidecarReportPath)).toBe(true);
      expect(existsSync(result.summary.sidecarHtmlReportPath)).toBe(true);
    },
    60_000,
  );
});
