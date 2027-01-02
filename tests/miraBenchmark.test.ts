import { describe, expect, it } from "vitest";
import { runMiraBenchmark } from "../benchmarks/mira.js";

describe("Mira benchmark configuration", () => {
  it("requires an explicit source repository instead of a machine-specific default", async () => {
    await expect(runMiraBenchmark()).rejects.toThrow(
      'Missing Mira source repository. Run `npm run bench:mira -- --source "<git-repo-path>"`.',
    );
  });
});
