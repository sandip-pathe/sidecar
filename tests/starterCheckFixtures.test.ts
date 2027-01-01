import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";
import { runSlopDetectorOracle } from "../src/oracles/slopDetector.js";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

const fixtures = [
  {
    ruleId: "empty_catch",
    path: "src/parser.ts",
    clean: `function parseJson(input: string): unknown {
  try { return JSON.parse(input); }
  catch (error) { throw new Error("Invalid JSON", { cause: error }); }
}
`,
    bad: `function parseJson(input: string): unknown {
  try { return JSON.parse(input); } catch {}
  throw new Error("Unable to parse input");
}
`,
    message: "rethrow with context",
  },
  {
    ruleId: "any_cast",
    path: "src/normalize.ts",
    clean: `function normalize(value: unknown): unknown {
  return value;
}
`,
    bad: `function normalize(value: unknown): unknown {
  return value as any;
}
`,
    message: "narrow the value or use a precise type",
  },
  {
    ruleId: "ts_ignore",
    path: "src/retry.ts",
    clean: "const retryCount: number = 3;\n",
    bad: `// @ts-ignore
const retryCount: number = "three";
`,
    message: "correct the type or narrow the value",
  },
  {
    ruleId: "skipped_test",
    path: "tests/parser.test.ts",
    clean: `it("parses valid input", () => { expect(true).toBe(true); });
`,
    bad: `it.skip("parses valid input", () => { expect(true).toBe(true); });
`,
    message: "fix the failure and keep the test enabled",
  },
  {
    ruleId: "todo_fixme_stub",
    path: "src/retry.ts",
    clean: `function retryOnce(attempt: number): number {
  if (attempt < 0) throw new Error("Invalid attempt");
  return attempt + 1;
}
`,
    bad: `// TODO: implement retry behavior
function retryOnce(attempt: number): number { return attempt + 1; }
`,
    message: "implement the behavior or remove the unfinished placeholder",
  },
  {
    ruleId: "placeholder_return",
    path: "src/user.ts",
    clean: `function loadUser(id: string): { id: string; active: boolean } {
  return { id, active: true };
}
`,
    bad: `function loadUser(): Record<string, never> { return {}; }
`,
    message: "implement its real behavior",
  },
];

const temporaryRepos: string[] = [];
afterEach(() => temporaryRepos.splice(0).forEach(cleanupTempDir));
const git = (repo: string, ...args: string[]) => execa("git", args, { cwd: repo });
async function commit(repo: string, message: string): Promise<void> {
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", message);
}
async function initRepo(repo: string): Promise<void> {
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.name", "Sidecar Fixture");
  await git(repo, "config", "user.email", "sidecar-fixtures@example.test");
}
const scan = (repoPath: string, path: string) =>
  runSlopDetectorOracle({ repoPath, changedFiles: [path] });
describe("zero-token starter rule commits", () => {
  it.each(fixtures)("$ruleId blocks a bad commit and passes a clean repair", async (fixture) => {
    const repo = createTempDir("sidecar-starter-rule-");
    temporaryRepos.push(repo);
    await initRepo(repo);
    writeRepoFile(repo, fixture.path, fixture.clean);
    await commit(repo, "clean baseline");
    expect(scan(repo, fixture.path).passed).toBe(true);
    writeRepoFile(repo, fixture.path, fixture.bad);
    await commit(repo, "agent: introduce deterministic violation");
    const badResult = scan(repo, fixture.path);
    const finding = badResult.slopFindings?.find((item) => item.ruleId === fixture.ruleId);
    expect(badResult.passed).toBe(false);
    expect(finding?.message).toContain(fixture.message);
    writeRepoFile(repo, fixture.path, fixture.clean);
    await commit(repo, "fix: restore clean behavior");
    expect(scan(repo, fixture.path).passed).toBe(true);
    expect((await git(repo, "rev-list", "--count", "HEAD")).stdout).toBe("3");
  }, 60_000);
});
