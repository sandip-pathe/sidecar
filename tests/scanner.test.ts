import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  normalizeDiagnosticPath,
  parseEslintDiagnostics,
  parseTypeScriptDiagnostics,
  scanRepository,
} from "../src/scanner.js";
import { cleanupTempDir, createTempRepo } from "./helpers.js";

const temporaryRepos: string[] = [];

function createRepo(files: Record<string, string>): string {
  const repoPath = createTempRepo("sidecar-scanner-", files);
  temporaryRepos.push(repoPath);
  return repoPath;
}

afterEach(() => {
  for (const repoPath of temporaryRepos.splice(0)) {
    cleanupTempDir(repoPath);
  }
});

describe("scanner", () => {
  it("parses TypeScript diagnostics", () => {
    const findings = parseTypeScriptDiagnostics(
      "src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.",
    );

    expect(findings).toEqual([
      {
        filePath: "src/a.ts",
        line: 3,
        column: 7,
        ruleId: "TS2322",
        message: "Type 'string' is not assignable to type 'number'.",
      },
    ]);
  });

  it("parses ESLint diagnostics with rule IDs", () => {
    const findings = parseEslintDiagnostics(
      "src/a.ts:4:8: error Unexpected any [no-explicit-any]",
    );

    expect(findings).toEqual([
      {
        filePath: "src/a.ts",
        line: 4,
        column: 8,
        ruleId: "eslint:no-explicit-any",
        message: "Unexpected any",
      },
    ]);
  });

  it("parses ESLint stylish output", () => {
    const findings = parseEslintDiagnostics(
      [
        "D:\\repo\\src\\a.ts",
        "  2:9  error  'unused' is assigned a value but never used  @typescript-eslint/no-unused-vars",
      ].join("\n"),
    );

    expect(findings).toEqual([
      {
        filePath: "D:\\repo\\src\\a.ts",
        line: 2,
        column: 9,
        ruleId: "eslint:@typescript-eslint/no-unused-vars",
        message: "'unused' is assigned a value but never used",
      },
    ]);
  });

  it("normalizes absolute and relative diagnostic paths to repo-relative POSIX paths", () => {
    const repoPath = createRepo({});

    expect(normalizeDiagnosticPath(repoPath, join(repoPath, "src", "a.ts"))).toBe(
      "src/a.ts",
    );
    expect(normalizeDiagnosticPath(repoPath, "./src\\nested\\b.ts")).toBe(
      "src/nested/b.ts",
    );
    expect(normalizeDiagnosticPath(repoPath, "src/c.ts")).toBe("src/c.ts");
    expect(
      normalizeDiagnosticPath(repoPath, join(repoPath, "..", "outside", "d.ts")),
    ).toBe("../outside/d.ts");
  });

  it("groups slop findings by file and rule and respects maxIssues", async () => {
    const repoPath = createRepo({
      "package.json": JSON.stringify({
        private: true,
        scripts: {
          typecheck: "node -e \"process.exit(0)\"",
          lint: "node -e \"process.exit(0)\"",
          test: "node -e \"process.exit(0)\"",
        },
      }),
      "src/example.ts": [
        "// TODO: first",
        "// TODO: second",
        "export function example(value: number) { return value + 1; }",
      ].join("\n"),
      "tests/example.test.ts": [
        "import { example } from \"../src/example.js\";",
        "example(1);",
      ].join("\n"),
    });

    const allIssues = await scanRepository({
      repoPath,
      typecheckCommand: "node -e \"process.exit(0)\"",
      lintCommand: "node -e \"process.exit(0)\"",
      testCommand: "node -e \"process.exit(0)\"",
    });
    const boundedIssues = await scanRepository({
      repoPath,
      maxIssues: 1,
      typecheckCommand: "node -e \"process.exit(0)\"",
      lintCommand: "node -e \"process.exit(0)\"",
      testCommand: "node -e \"process.exit(0)\"",
    });

    expect(allIssues).toHaveLength(1);
    expect(allIssues[0]?.ruleId).toBe("todo_fixme_stub");
    expect(allIssues[0]?.message).toContain("2 time(s)");
    expect(allIssues[0]?.fingerprint).toBeDefined();
    expect(boundedIssues).toHaveLength(1);
  });

  it("excludes benchmark harness and test fixture placeholder noise from the local queue", async () => {
    const repoPath = createRepo({
      "package.json": JSON.stringify({
        private: true,
        scripts: {
          typecheck: "node -e \"process.exit(0)\"",
          lint: "node -e \"process.exit(0)\"",
          test: "node -e \"process.exit(0)\"",
        },
      }),
      "src/real.ts":
        "export function add(a: number, b: number) { return a + b; }\n",
      "tests/real.test.ts": [
        "import { add } from \"../src/real.js\";",
        "add(1, 2);",
      ].join("\n"),
      "tests/helper.test.ts": "export function stub() { return null; }\n",
      "tests/fixtures/child.ts":
        "export function placeholder() { return null; }\n",
      "benchmarks/mira.ts":
        "export function harness() { try {} catch {} }\n",
    });

    const issues = await scanRepository({
      repoPath,
      typecheckCommand: "node -e \"process.exit(0)\"",
      lintCommand: "node -e \"process.exit(0)\"",
      testCommand: "node -e \"process.exit(0)\"",
    });

    expect(issues).toEqual([]);
  });
});
