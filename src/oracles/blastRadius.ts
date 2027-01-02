import { getDiffStats } from "../git.js";
import type { DiffStats, OracleResult } from "../types.js";

export const DEFAULT_MAX_FILES_CHANGED = 2;
export const DEFAULT_MAX_LINES_CHANGED = 60;

export const DEFAULT_PROTECTED_PATTERNS: readonly string[] = [
  "package.json",
  ".env",
  ".env.*",
  ".env*",
  ".github/workflows/**",
  ".gitlab-ci.yml",
  ".circleci/**",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
];

// These repo-maintained paths are explicitly reviewed and may be updated;
// every other environment or CI configuration path remains protected.
const REPO_MAINTAINED_PATHS = new Set([
  ".env.example",
  ".github/workflows/sidecar.yml",
  ".github/workflows/sidecar-pr.yml",
]);

// Keep the reviewed README demo GIF as the only permitted binary change.
const ALLOWED_BINARY_PATHS = new Set(["docs/assets/sidecar-demo.gif"]);

export const DEFAULT_GENERATED_PATTERNS: readonly string[] = [
  "dist/**",
  "build/**",
  "coverage/**",
  "node_modules/**",
  "**/*.min.js",
  "**/*.min.css",
  "**/*.map",
  "**/*.generated.*",
  "**/*.gen.*",
  "**/__generated__/**",
];

export interface BlastRadiusOptions {
  maxFilesChanged?: number | undefined;
  maxLinesChanged?: number | undefined;
  protectedPaths?: readonly string[] | undefined;
  baseRef?: string | undefined;
}

export interface BlastRadiusEvaluation {
  passed: boolean;
  reasons: string[];
  protectedFiles: string[];
  binaryFiles: string[];
  generatedFiles: string[];
  totalLinesChanged: number;
}

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function globToRegExp(pattern: string): RegExp {
  const normalized = normalizePath(pattern);
  let source = "^";

  for (let index = 0; index < normalized.length; index += 1) {
    const character = normalized[index];

    if (character === undefined) {
      continue;
    }

    if (character === "*") {
      const next = normalized[index + 1];

      if (next === "*") {
        const after = normalized[index + 2];

        if (after === "/") {
          source += "(?:.*/)?";
          index += 2;
        } else {
          source += ".*";
          index += 1;
        }
      } else {
        source += "[^/]*";
      }
      continue;
    }

    if (character === "?") {
      source += "[^/]";
      continue;
    }

    if ("\\^$+?.()|{}[]".includes(character)) {
      source += `\\${character}`;
      continue;
    }

    source += character;
  }

  source += "$";
  return new RegExp(source);
}

export function isProtectedPath(
  filePath: string,
  patterns: readonly string[] = DEFAULT_PROTECTED_PATTERNS,
): boolean {
  const normalized = normalizePath(filePath);
  if (
    patterns === DEFAULT_PROTECTED_PATTERNS &&
    REPO_MAINTAINED_PATHS.has(normalized)
  ) {
    return false;
  }
  return patterns.some((pattern) => globToRegExp(pattern).test(normalized));
}

export function isGeneratedPath(
  filePath: string,
  patterns: readonly string[] = DEFAULT_GENERATED_PATTERNS,
): boolean {
  const normalized = normalizePath(filePath);
  return patterns.some((pattern) => globToRegExp(pattern).test(normalized));
}

export function evaluateBlastRadius(
  stats: DiffStats,
  options: BlastRadiusOptions = {},
): BlastRadiusEvaluation {
  const maxFilesChanged =
    options.maxFilesChanged ?? DEFAULT_MAX_FILES_CHANGED;
  const maxLinesChanged =
    options.maxLinesChanged ?? DEFAULT_MAX_LINES_CHANGED;
  const protectedPatterns =
    options.protectedPaths ?? DEFAULT_PROTECTED_PATTERNS;
  const totalLinesChanged = stats.linesAdded + stats.linesDeleted;
  const normalizedPaths = stats.files.map((file) =>
    normalizePath(file.path),
  );
  const protectedFiles = normalizedPaths.filter((filePath) =>
    isProtectedPath(filePath, protectedPatterns),
  );
  const binaryFiles = stats.files
    .filter((file) => file.binary)
    .map((file) => normalizePath(file.path));
  const blockedBinaryFiles = binaryFiles.filter(
    (filePath) => !ALLOWED_BINARY_PATHS.has(filePath),
  );
  const generatedFiles = normalizedPaths.filter((filePath) =>
    isGeneratedPath(filePath),
  );
  const reasons: string[] = [];

  if (stats.filesChanged > maxFilesChanged) {
    reasons.push(
      `Files changed ${stats.filesChanged} exceeds limit ${maxFilesChanged}`,
    );
  }

  if (totalLinesChanged > maxLinesChanged) {
    reasons.push(
      `Lines changed ${totalLinesChanged} exceeds limit ${maxLinesChanged}`,
    );
  }

  if (protectedFiles.length > 0) {
    reasons.push(`Protected paths touched: ${protectedFiles.join(", ")}`);
  }

  if (blockedBinaryFiles.length > 0) {
    reasons.push(`Binary files changed: ${blockedBinaryFiles.join(", ")}`);
  }

  if (generatedFiles.length > 0) {
    reasons.push(`Generated files changed: ${generatedFiles.join(", ")}`);
  }

  return {
    passed: reasons.length === 0,
    reasons,
    protectedFiles,
    binaryFiles,
    generatedFiles,
    totalLinesChanged,
  };
}

export async function runBlastRadiusOracle(
  repoPath: string,
  options: BlastRadiusOptions = {},
): Promise<OracleResult> {
  const startedAt = Date.now();
  const stats = await getDiffStats(repoPath, options.baseRef ?? "HEAD");
  const evaluation = evaluateBlastRadius(stats, options);
  const maxFilesChanged =
    options.maxFilesChanged ?? DEFAULT_MAX_FILES_CHANGED;
  const maxLinesChanged =
    options.maxLinesChanged ?? DEFAULT_MAX_LINES_CHANGED;
  const details = [
    `Files changed: ${stats.filesChanged} (limit ${maxFilesChanged})`,
    `Lines changed: ${evaluation.totalLinesChanged} (+${stats.linesAdded}/-${stats.linesDeleted}, limit ${maxLinesChanged})`,
    ...evaluation.reasons,
  ].join("\n");

  return {
    gate: "blast_radius",
    passed: evaluation.passed,
    status: evaluation.passed ? "pass" : "fail",
    durationMs: Date.now() - startedAt,
    summary: evaluation.passed
      ? `Within blast-radius limits (${stats.filesChanged} files, ${evaluation.totalLinesChanged} lines)`
      : `Blast-radius violation: ${evaluation.reasons.join("; ")}`,
    details,
  };
}
