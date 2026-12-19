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

export function cleanupTempDir(repoPath: string): void {
  rmSync(repoPath, { recursive: true, force: true });
}
