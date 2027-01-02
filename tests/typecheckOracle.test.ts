import { describe, expect, it } from "vitest";
import { runTypecheckOracle } from "../src/oracles/typecheck.js";
import { cleanupTempDir, createTempRepo } from "./helpers.js";

describe("typecheck oracle", () => {
  it("returns skipped_no_runner with the typecheck summary when no script exists", async () => {
    const repoPath = createTempRepo("sidecar-typecheck-oracle-", {
      "package.json": JSON.stringify({ scripts: { lint: "eslint ." } }),
    });
    try {
      const result = await runTypecheckOracle(repoPath);

      expect(result.gate).toBe("typecheck");
      expect(result.passed).toBe(false);
      expect(result.status).toBe("skipped_no_runner");
      expect(result.summary).toContain("No typecheck script found");
    } finally {
      cleanupTempDir(repoPath);
    }
  });

  it("passes and fails an override command by its exit code", async () => {
    const repoPath = createTempRepo("sidecar-typecheck-oracle-", {
      "pass.mjs": "process.exit(0);\n",
      "fail.mjs": "console.error('type error');\nprocess.exit(2);\n",
    });
    try {
      const passed = await runTypecheckOracle(repoPath, {
        overrideCommand: "node pass.mjs",
      });

      expect(passed.passed).toBe(true);
      expect(passed.status).toBe("pass");
      expect(passed.summary).toBe("typecheck passed");

      const failed = await runTypecheckOracle(repoPath, {
        overrideCommand: "node fail.mjs",
      });

      expect(failed.passed).toBe(false);
      expect(failed.status).toBe("fail");
      expect(failed.summary).toBe("typecheck failed with exit code 2");
      expect(failed.details).toContain("type error");
    } finally {
      cleanupTempDir(repoPath);
    }
  });
});
