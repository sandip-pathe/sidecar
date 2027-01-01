import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSlopDetectorOracle } from "./oracles/slopDetector.js";
import type { SlopFinding } from "./types.js";

const BAD_PARSER = `function parseJson(input: string): unknown {
  try {
    return JSON.parse(input) as unknown;
  } catch {
    // Intentionally empty: the demo should catch this swallowed parse error.
  }
  throw new Error("Unable to parse input");
}
`;

export async function runSidecarDemo(tempRoot = tmpdir()): Promise<{
  caught: boolean;
  finding: SlopFinding | undefined;
  findings: SlopFinding[];
}> {
  const repo = await mkdtemp(join(tempRoot, "sidecar-demo-"));
  try {
    await mkdir(join(repo, "src"), { recursive: true });
    await writeFile(join(repo, "src/parser.ts"), BAD_PARSER, "utf8");
    const findings =
      runSlopDetectorOracle({ repoPath: repo, changedFiles: ["src/parser.ts"] })
        .slopFindings ?? [];
    const finding = findings.find((item) => item.ruleId === "empty_catch");
    return { caught: findings.length === 1 && finding !== undefined, finding, findings };
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}
