import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PatchEdit } from "./types.js";

export class UnsafeEditPathError extends Error {
  public readonly requestedPath: string;

  public constructor(requestedPath: string) {
    super(`Rejected unsafe patch path: ${requestedPath}`);
    this.name = "UnsafeEditPathError";
    this.requestedPath = requestedPath;
  }
}

export class AmbiguousSearchReplaceError extends Error {
  public readonly requestedPath: string;
  public readonly search: string;

  public constructor(requestedPath: string, search: string) {
    super(
      `Rejected ambiguous search/replace edit for ${requestedPath}: search text must occur exactly once`,
    );
    this.name = "AmbiguousSearchReplaceError";
    this.requestedPath = requestedPath;
    this.search = search;
  }
}

export function normalizeEditPath(editPath: string): string {
  return editPath.replace(/\\/g, "/").trim();
}

export function isSafeRelativePath(editPath: string): boolean {
  const normalized = normalizeEditPath(editPath);

  if (
    normalized.length === 0 ||
    normalized.includes("\0") ||
    normalized.startsWith("/") ||
    normalized.startsWith("./") === false &&
      normalized.startsWith("../") === false &&
      /^[A-Za-z]:/.test(normalized)
  ) {
    return false;
  }

  const segments = normalized.split("/");

  return !segments.some(
    (segment) => segment === ".." || segment.length === 0,
  );
}

export function resolveEditPath(repoPath: string, editPath: string): string {
  if (!isSafeRelativePath(editPath)) {
    throw new UnsafeEditPathError(editPath);
  }

  return join(repoPath, normalizeEditPath(editPath));
}

function detectEol(content: string): "\r\n" | "\n" {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

function normalizeToLf(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function applySearchReplace(
  absolutePath: string,
  edit: { path: string; search: string; replace: string },
): void {
  if (!existsSync(absolutePath)) {
    throw new Error(`Patch target does not exist: ${edit.path}`);
  }

  const content = readFileSync(absolutePath, "utf8");
  const eol = detectEol(content);
  const normalizedContent = normalizeToLf(content);
  const normalizedSearch = normalizeToLf(edit.search);
  const normalizedReplace = normalizeToLf(edit.replace);
  const firstIndex = normalizedContent.indexOf(normalizedSearch);

  if (firstIndex === -1) {
    throw new Error(`Patch search text not found in ${edit.path}`);
  }

  if (normalizedContent.indexOf(normalizedSearch, firstIndex + 1) !== -1) {
    throw new AmbiguousSearchReplaceError(edit.path, edit.search);
  }

  const updatedLf = `${normalizedContent.slice(0, firstIndex)}${normalizedReplace}${normalizedContent.slice(firstIndex + normalizedSearch.length)}`;
  const updated =
    eol === "\r\n" ? updatedLf.replace(/\n/g, "\r\n") : updatedLf;
  writeFileSync(absolutePath, updated, "utf8");
}

function applyContent(
  absolutePath: string,
  edit: { path: string; content: string },
): void {
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, edit.content, "utf8");
}

export function applyPatchEdits(
  repoPath: string,
  edits: readonly PatchEdit[],
): string[] {
  const appliedPaths: string[] = [];

  for (const edit of edits) {
    const absolutePath = resolveEditPath(repoPath, edit.path);

    if ("search" in edit && "replace" in edit) {
      applySearchReplace(absolutePath, edit);
    } else if ("content" in edit) {
      applyContent(absolutePath, edit);
    } else {
      throw new Error("Patch edit must be search/replace or full-content");
    }

    appliedPaths.push(normalizeEditPath(edit.path));
  }

  return appliedPaths;
}
