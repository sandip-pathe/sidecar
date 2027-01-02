import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { execa } from "execa";
import { compareStrings } from "./compare.js";
import { getDiffStats } from "./git.js";
import type { CompactLLMContext } from "./types.js";

const DEFAULT_MAX_DIFF_LINES = 200;
const DEFAULT_MAX_LOG_LINES = 120;
const DEFAULT_MAX_IMPORTED_FILES = 5;
const DEFAULT_MAX_IMPORTED_LINES = 80;
const MAX_REPO_FILES = 500;
const IGNORED_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  "dist",
  "coverage",
  "runs",
  ".vitest",
]);

const TS_IMPORT_PATTERN =
  /(?:from\s+["']([^"']+)["']|import\s+["']([^"']+)["'])/g;
const PYTHON_IMPORT_PATTERN = /(?:from\s+([.\w]+)\s+import|import\s+([.\w]+))/g;

export interface CompactContextInput {
  repoPath: string;
  changedFiles?: readonly string[] | undefined;
  logText?: string | undefined;
  baseRef?: string | undefined;
  branchBaseRef?: string | undefined;
  maxDiffLines?: number | undefined;
  maxLogLines?: number | undefined;
  maxImportedFiles?: number | undefined;
  maxImportedLines?: number | undefined;
}

function listRepoFiles(repoPath: string): string[] {
  const files: string[] = [];

  function visit(absoluteDirectory: string): void {
    if (files.length >= MAX_REPO_FILES) {
      return;
    }

    const entries = readdirSync(absoluteDirectory, {
      withFileTypes: true,
    }).sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of entries) {
      if (files.length >= MAX_REPO_FILES) {
        return;
      }

      const absolutePath = join(absoluteDirectory, entry.name);

      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) {
          visit(absolutePath);
        }
        continue;
      }

      if (entry.isFile()) {
        files.push(normalizePath(relative(repoPath, absolutePath)));
      }
    }
  }

  if (existsSync(repoPath)) {
    visit(repoPath);
  }

  return files.sort((left, right) => left.localeCompare(right));
}

function takeLastLines(text: string, maxLines: number): string {
  const lines = text.trimEnd().split(/\r?\n/);
  return lines.slice(Math.max(0, lines.length - maxLines)).join("\n");
}

function takeFirstLines(text: string, maxLines: number): string {
  return text.trimEnd().split(/\r?\n/).slice(0, maxLines).join("\n");
}

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function isTypeScriptLike(filePath: string): boolean {
  return /\.(?:ts|tsx|js|jsx|mjs|cjs)$/i.test(filePath);
}

function isPythonFile(filePath: string): boolean {
  return /\.py$/i.test(filePath);
}

function parseImportSpecifiers(filePath: string, content: string): string[] {
  const specifiers = new Set<string>();

  if (isTypeScriptLike(filePath)) {
    for (const match of content.matchAll(TS_IMPORT_PATTERN)) {
      const specifier = match[1] ?? match[2];
      if (specifier !== undefined) {
        specifiers.add(specifier);
      }
    }
  }

  if (isPythonFile(filePath)) {
    for (const match of content.matchAll(PYTHON_IMPORT_PATTERN)) {
      const specifier = match[1] ?? match[2];
      if (specifier !== undefined) {
        specifiers.add(specifier);
      }
    }
  }

  return Array.from(specifiers).sort(compareStrings);
}

function candidatePathsForImport(
  filePath: string,
  specifier: string,
): string[] {
  if (!specifier.startsWith(".")) {
    return [];
  }

  const directory = posix.dirname(normalizePath(filePath));
  const rawPath = isPythonFile(filePath)
    ? posix.normalize(posix.join(directory, specifier.replace(/\./g, "/")))
    : posix.normalize(posix.join(directory, specifier));
  const basePath = rawPath
    .replace(/^\.\//, "")
    .replace(/\.(?:js|jsx|mjs|cjs)$/i, "");
  const extensions = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py"];

  return [
    ...extensions.map((extension) => `${basePath}${extension}`),
    ...extensions.map((extension) => `${basePath}/index${extension}`),
  ];
}

function resolveImports(
  repoPath: string,
  changedFiles: readonly string[],
): string[] {
  const imported = new Set<string>();

  for (const changedFile of changedFiles) {
    const absoluteChangedFile = join(repoPath, changedFile);
    if (!existsSync(absoluteChangedFile)) {
      continue;
    }

    const content = readFileSync(absoluteChangedFile, "utf8");
    for (const specifier of parseImportSpecifiers(changedFile, content)) {
      for (const candidate of candidatePathsForImport(changedFile, specifier)) {
        if (existsSync(join(repoPath, candidate))) {
          imported.add(candidate);
          break;
        }
      }
    }
  }

  return Array.from(imported).sort((left, right) =>
    left.localeCompare(right),
  );
}

export async function buildCompactContext(
  input: CompactContextInput,
): Promise<CompactLLMContext> {
  const maxDiffLines =
    input.maxDiffLines ?? DEFAULT_MAX_DIFF_LINES;
  const maxLogLines = input.maxLogLines ?? DEFAULT_MAX_LOG_LINES;
  const maxImportedFiles =
    input.maxImportedFiles ?? DEFAULT_MAX_IMPORTED_FILES;
  const maxImportedLines =
    input.maxImportedLines ?? DEFAULT_MAX_IMPORTED_LINES;
  const baseRef = input.baseRef ?? "HEAD";

  const stats = await getDiffStats(input.repoPath, baseRef);
  const changedFiles = Array.from(
    new Set(
      (input.changedFiles ?? stats.files.map((file) => file.path)).map(
        normalizePath,
      ),
    ),
  ).sort((left, right) => left.localeCompare(right));

  let workingDiff = "";
  if (changedFiles.length > 0) {
    const result = await execa(
      "git",
      ["diff", "--unified=3", baseRef, "--", ...changedFiles],
      {
        cwd: input.repoPath,
        reject: false,
      },
    );
    workingDiff = result.stdout ?? "";
  }

  let branchDiff = "";
  const branchBaseRef = input.branchBaseRef?.trim();
  if (branchBaseRef !== undefined && branchBaseRef.length > 0) {
    const result = await execa(
      "git",
      ["diff", "--unified=3", `${branchBaseRef}...HEAD`],
      {
        cwd: input.repoPath,
        reject: false,
      },
    );

    if (result.exitCode === 0) {
      branchDiff = result.stdout ?? "";
    }
  }

  const diffSections: string[] = [];
  if (workingDiff.trim().length > 0) {
    diffSections.push(workingDiff.trimEnd());
  }
  if (branchDiff.trim().length > 0) {
    diffSections.push(
      `# Branch diff (${branchBaseRef}...HEAD)\n${branchDiff.trimEnd()}`,
    );
  }
  const diff = diffSections.join("\n\n");
  const originalDiffLineCount = diff.trimEnd().split(/\r?\n/).length;
  const boundedDiff = takeFirstLines(diff, maxDiffLines);
  const logTail =
    input.logText === undefined ? "" : takeLastLines(input.logText, maxLogLines);
  const importedFiles = resolveImports(input.repoPath, changedFiles).slice(
    0,
    maxImportedFiles,
  );
  const existingChangedFiles = changedFiles.filter((filePath) =>
    existsSync(join(input.repoPath, filePath)),
  );
  const contextFiles = Array.from(
    new Set([...existingChangedFiles, ...importedFiles]),
  ).slice(0, maxImportedFiles);

  const importedContext = contextFiles
    .map((filePath) => {
      const content = readFileSync(join(input.repoPath, filePath), "utf8");
      return `### ${filePath}\n${takeFirstLines(content, maxImportedLines)}`;
    })
    .join("\n\n");

  const truncated =
    originalDiffLineCount > maxDiffLines ||
    (input.logText?.trimEnd().split(/\r?\n/).length ?? 0) > maxLogLines ||
    resolveImports(input.repoPath, changedFiles).length > maxImportedFiles ||
    existingChangedFiles.length + importedFiles.length > maxImportedFiles;

  return {
    diff: boundedDiff,
    logTail,
    importedContext,
    repoFiles: listRepoFiles(input.repoPath),
    truncated,
  };
}
