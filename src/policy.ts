import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { execa } from "execa";

export const GOVERNANCE_POLICY_FILES = [
  "apply.md",
  "approve.md",
  "merge.md",
  "risk.md",
] as const;

export type GovernancePolicyFileName = (typeof GOVERNANCE_POLICY_FILES)[number];

export const INSTRUCTION_ROOT_FILES = [
  "AGENTS.md",
  "CLAUDE.md",
  ".cursorrules",
] as const;

export const INSTRUCTION_DIRECTORIES = [
  ".cursor/rules",
  ".claude/rules",
  ".sidecar/review",
] as const;

const MAX_INSTRUCTION_FILE_BYTES = 200_000;
const MAX_INCLUDE_DEPTH = 10;
const INCLUDE_PATTERN = /(?:^|\s)@([A-Za-z0-9._/-]+)/g;

export interface GitFileReader {
  read(ref: string, filePath: string): Promise<string | null>;
}

export class GitShowFileReader implements GitFileReader {
  public constructor(private readonly repoPath: string) {}

  public async read(ref: string, filePath: string): Promise<string | null> {
    const result = await execa(
      "git",
      ["show", `${ref}:${filePath}`],
      {
        cwd: this.repoPath,
        reject: false,
      },
    );

    if (result.exitCode !== 0) {
      return null;
    }

    return result.stdout;
  }
}

export interface GovernancePolicyFile {
  name: GovernancePolicyFileName;
  path: string;
  content: string;
  sourceRef: string;
}

export interface GovernancePolicyBundle {
  defaultBranch: string;
  files: GovernancePolicyFile[];
  missingFiles: string[];
}

export interface InstructionFile {
  path: string;
  content: string;
  includes: string[];
  missingIncludes: string[];
}

export interface InstructionBundle {
  files: InstructionFile[];
  untrusted: true;
}

export interface LoadGovernancePolicyOptions {
  repoPath: string;
  defaultBranch?: string | undefined;
  reader?: GitFileReader | undefined;
}

export interface LoadInstructionFilesOptions {
  repoPath: string;
  rootFiles?: readonly string[] | undefined;
  directories?: readonly string[] | undefined;
}

function toPosixPath(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

function normalizeRepositoryPath(
  repoPath: string,
  filePath: string,
): string | null {
  const absolutePath = isAbsolute(filePath)
    ? filePath
    : resolve(repoPath, filePath);
  const relativePath = toPosixPath(relative(repoPath, absolutePath));

  if (
    relativePath.length === 0 ||
    relativePath.startsWith("..") ||
    isAbsolute(relativePath) ||
    relativePath.includes("\0")
  ) {
    return null;
  }

  return relativePath.replace(/^\.\//, "");
}

function isMarkdownLike(filePath: string): boolean {
  return /\.(?:md|markdown|txt)$/i.test(filePath);
}

function walkInstructionDirectory(
  repoPath: string,
  directoryPath: string,
): string[] {
  const absoluteDirectory = join(repoPath, directoryPath);
  const files: string[] = [];

  if (!existsSync(absoluteDirectory)) {
    return files;
  }

  for (const entry of readdirSync(absoluteDirectory, {
    withFileTypes: true,
  }).sort((left, right) => left.name.localeCompare(right.name))) {
    const absolutePath = join(absoluteDirectory, entry.name);

    if (entry.isDirectory()) {
      files.push(...walkInstructionDirectory(repoPath, absolutePath));
      continue;
    }

    if (entry.isFile() && isMarkdownLike(entry.name)) {
      const normalized = normalizeRepositoryPath(repoPath, absolutePath);
      if (normalized !== null) {
        files.push(normalized);
      }
    }
  }

  return files;
}

function discoverInstructionFiles(options: LoadInstructionFilesOptions): string[] {
  const rootFiles =
    options.rootFiles ?? INSTRUCTION_ROOT_FILES;
  const directories = options.directories ?? INSTRUCTION_DIRECTORIES;
  const files: string[] = [];

  for (const rootFile of rootFiles) {
    const absolutePath = join(options.repoPath, rootFile);
    if (existsSync(absolutePath) && statSync(absolutePath).isFile()) {
      const normalized = normalizeRepositoryPath(options.repoPath, absolutePath);
      if (normalized !== null) {
        files.push(normalized);
      }
    }
  }

  for (const directory of directories) {
    files.push(...walkInstructionDirectory(options.repoPath, directory));
  }

  return Array.from(new Set(files)).sort((left, right) =>
    left.localeCompare(right),
  );
}

function extractIncludes(content: string): string[] {
  const includes: string[] = [];
  let inFence = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();

    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }

    if (inFence) {
      continue;
    }

    for (const match of line.matchAll(INCLUDE_PATTERN)) {
      const include = match[1];
      if (include !== undefined && !include.startsWith("@")) {
        includes.push(include);
      }
    }
  }

  return Array.from(new Set(includes));
}

function resolveIncludePath(
  repoPath: string,
  includingFilePath: string,
  includePath: string,
): string | null {
  const rawPath = includePath.startsWith("./") || includePath.startsWith("../")
    ? join(dirname(join(repoPath, includingFilePath)), includePath)
    : join(repoPath, includePath);

  return normalizeRepositoryPath(repoPath, rawPath);
}

function readInstructionFile(repoPath: string, filePath: string): string {
  const absolutePath = join(repoPath, filePath);
  const content = readFileSync(absolutePath, "utf8");

  if (Buffer.byteLength(content, "utf8") > MAX_INSTRUCTION_FILE_BYTES) {
    throw new Error(
      `Instruction file exceeds ${MAX_INSTRUCTION_FILE_BYTES} bytes: ${filePath}`,
    );
  }

  return content;
}

function collectInstructionFile(
  repoPath: string,
  filePath: string,
  visited: Set<string>,
  depth: number,
): InstructionFile[] {
  if (visited.has(filePath) || depth > MAX_INCLUDE_DEPTH) {
    return [];
  }

  visited.add(filePath);
  const absolutePath = join(repoPath, filePath);

  if (!existsSync(absolutePath) || !statSync(absolutePath).isFile()) {
    return [];
  }

  const content = readInstructionFile(repoPath, filePath);
  const rawIncludes = extractIncludes(content);
  const resolvedIncludes: string[] = [];
  const missingIncludes: string[] = [];
  const nested: InstructionFile[] = [];

  for (const include of rawIncludes) {
    const resolved = resolveIncludePath(repoPath, filePath, include);

    if (resolved === null) {
      missingIncludes.push(include);
      continue;
    }

    const absoluteIncludePath = join(repoPath, resolved);
    if (!existsSync(absoluteIncludePath) || !statSync(absoluteIncludePath).isFile()) {
      missingIncludes.push(include);
      continue;
    }

    resolvedIncludes.push(resolved);
    nested.push(...collectInstructionFile(repoPath, resolved, visited, depth + 1));
  }

  return [
    {
      path: filePath,
      content,
      includes: resolvedIncludes,
      missingIncludes,
    },
    ...nested,
  ];
}

export function loadInstructionFiles(
  options: LoadInstructionFilesOptions,
): InstructionBundle {
  const discovered = discoverInstructionFiles(options);
  const visited = new Set<string>();
  const files = discovered.flatMap((filePath) =>
    collectInstructionFile(options.repoPath, filePath, visited, 0),
  );

  return {
    files,
    untrusted: true,
  };
}

export async function loadGovernancePolicyFromDefaultBranch(
  options: LoadGovernancePolicyOptions,
): Promise<GovernancePolicyBundle> {
  const defaultBranch =
    options.defaultBranch?.trim() ||
    process.env.SIDECAR_DEFAULT_BRANCH?.trim() ||
    "main";
  const reader = options.reader ?? new GitShowFileReader(options.repoPath);
  const refs = [defaultBranch, `origin/${defaultBranch}`];
  const files: GovernancePolicyFile[] = [];
  const missingFiles: string[] = [];

  for (const name of GOVERNANCE_POLICY_FILES) {
    const path = `.sidecar/config/${name}`;
    let loaded: GovernancePolicyFile | undefined;

    for (const ref of refs) {
      const content = await reader.read(ref, path);

      if (content !== null) {
        loaded = {
          name,
          path,
          content,
          sourceRef: ref,
        };
        break;
      }
    }

    if (loaded === undefined) {
      missingFiles.push(path);
      continue;
    }

    files.push(loaded);
  }

  return {
    defaultBranch,
    files,
    missingFiles,
  };
}

export function renderUntrustedInstructions(
  bundle: InstructionBundle,
): string {
  return bundle.files
    .map(
      (file) =>
        `<!-- untrusted repository instruction: ${file.path} -->\n${file.content.trim()}`,
    )
    .join("\n\n");
}

export function parsePolicyDirectives(content: string): Record<string, string> {
  const directives: Record<string, string> = {};
  let inFence = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();

    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }

    if (inFence || line.length === 0 || line.startsWith("#")) {
      continue;
    }

    const match = /^([A-Za-z][A-Za-z0-9_-]*)\s*[:=]\s*(\S.*)$/.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      directives[match[1].toLowerCase()] = match[2].trim();
    }
  }

  return directives;
}

export function policyAllowsAutoMerge(
  policy: GovernancePolicyBundle,
): boolean {
  const mergePolicy = policy.files.find((file) => file.name === "merge.md");

  if (mergePolicy === undefined) {
    return false;
  }

  const directives = parsePolicyDirectives(mergePolicy.content);
  const autoMerge = directives["auto-merge"] ?? directives["auto_merge"];
  const merge = directives.merge;

  if (
    autoMerge === "disabled" ||
    autoMerge === "false" ||
    merge === "deny" ||
    merge === "disabled"
  ) {
    return false;
  }

  return true;
}
