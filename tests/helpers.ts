import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function writeRepoFile(
  repoPath: string,
  relativePath: string,
  content: string,
): void {
  const absolutePath = join(repoPath, relativePath);
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, content, "utf8");
}

export function createTempRepo(
  prefix: string,
  files: Record<string, string>,
): string {
  const repoPath = createTempDir(prefix);

  for (const [relativePath, content] of Object.entries(files)) {
    writeRepoFile(repoPath, relativePath, content);
  }

  return repoPath;
}

export function cleanupTempDir(repoPath: string): void {
  rmSync(repoPath, { recursive: true, force: true });
}
