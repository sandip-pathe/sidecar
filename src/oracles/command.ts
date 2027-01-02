import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execa } from "execa";
import type { GateName, OracleResult, OracleStatus } from "../types.js";

export const DEFAULT_ORACLE_TIMEOUT_MS = 60_000;

interface PackageJson {
  scripts?: Record<string, string>;
}

export interface DetectedCommand {
  scriptName: string;
  command: string;
}

export interface OracleCommandRun {
  status: OracleStatus;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  output: string;
  durationMs: number;
  timedOut: boolean;
  command: string;
}

export interface PackageScriptOracleOptions {
  gate: GateName;
  repoPath: string;
  scriptCandidates: readonly string[];
  overrideCommand?: string | undefined;
  timeoutMs?: number | undefined;
  missingRunnerSummary: string;
}

export interface ParsedCommandLine {
  command: string;
  args: string[];
}

export function parseCommandLine(commandLine: string): ParsedCommandLine {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;

  for (const character of commandLine.trim()) {
    if (quote !== null) {
      if (character === quote) {
        quote = null;
      } else {
        current += character;
      }
      continue;
    }

    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }

    if (/\s/.test(character)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }

    current += character;
  }

  if (quote !== null) {
    throw new Error(`Unterminated quote in oracle command: ${commandLine}`);
  }

  if (current.length > 0) {
    tokens.push(current);
  }

  const [command, ...args] = tokens;

  if (command === undefined || command.length === 0) {
    throw new Error("Oracle command is empty");
  }

  return { command, args };
}

function resolveExecutable(command: string): string {
  if (
    process.platform === "win32" &&
    (command === "npm" ||
      command === "npx" ||
      command === "yarn" ||
      command === "pnpm")
  ) {
    return `${command}.cmd`;
  }

  return command;
}

export function readPackageJson(repoPath: string): PackageJson | null {
  const packageJsonPath = join(repoPath, "package.json");

  if (!existsSync(packageJsonPath)) {
    return null;
  }

  const parsed: unknown = JSON.parse(readFileSync(packageJsonPath, "utf8"));

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const scriptsValue = (parsed as { scripts?: unknown }).scripts;

  if (
    scriptsValue === null ||
    typeof scriptsValue !== "object" ||
    Array.isArray(scriptsValue)
  ) {
    return {};
  }

  const scripts: Record<string, string> = {};

  for (const [name, value] of Object.entries(scriptsValue)) {
    if (typeof value === "string") {
      scripts[name] = value;
    }
  }

  return { scripts };
}

export function detectPackageScript(
  repoPath: string,
  candidates: readonly string[],
): DetectedCommand | null {
  const packageJson = readPackageJson(repoPath);
  const scripts = packageJson?.scripts;

  if (scripts === undefined) {
    return null;
  }

  for (const candidate of candidates) {
    const script = scripts[candidate];

    if (typeof script === "string" && script.trim().length > 0) {
      return {
        scriptName: candidate,
        command: `npm run ${candidate}`,
      };
    }
  }

  return null;
}

export function killProcessTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }
  if (process.platform === "win32") {
    // Vitest workers and npm.cmd shims can outlive the parent on Windows;
    // taskkill /T terminates the full child tree. Resolve it from SystemRoot
    // instead of searching PATH (Sonar S4036).
    const taskkill = join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "taskkill.exe",
    );
    spawnSync(taskkill, ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch (directError) {
      // ESRCH: target already exited; EPERM: pid recycled by another user.
      const code = (directError as NodeJS.ErrnoException).code;
      if (code !== "ESRCH" && code !== "EPERM") {
        throw directError;
      }
    }
  }
}

export async function runOracleCommand(
  repoPath: string,
  command: string,
  options: { timeoutMs?: number | undefined } = {},
): Promise<OracleCommandRun> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_ORACLE_TIMEOUT_MS;
  const startedAt = Date.now();
  const parsed = parseCommandLine(command);

  const subprocess = execa(resolveExecutable(parsed.command), parsed.args, {
    cwd: repoPath,
    reject: false,
    timeout: timeoutMs,
    forceKillAfterDelay: 1000,
    // POSIX needs a detached process group so we can signal the whole tree;
    // Windows terminates the tree via taskkill /T using the parent pid.
    detached: process.platform !== "win32",
  });
  const pid = subprocess.pid;
  const result = await subprocess;

  if (result.timedOut === true && typeof pid === "number") {
    killProcessTree(pid);
  }

  const durationMs = Date.now() - startedAt;
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  const output = [stdout, stderr].filter((part) => part.length > 0).join("\n");
  const timedOut = result.timedOut === true;
  const exitCode = result.exitCode ?? null;

  let status: OracleStatus;

  if (timedOut) {
    status = "timeout";
  } else if (exitCode === 0) {
    status = "pass";
  } else {
    status = "fail";
  }

  return {
    status,
    exitCode,
    stdout,
    stderr,
    output,
    durationMs,
    timedOut,
    command,
  };
}

export async function runPackageScriptOracle(
  options: PackageScriptOracleOptions,
): Promise<OracleResult> {
  const startedAt = Date.now();
  const overrideCommand = options.overrideCommand?.trim();
  const detected =
    overrideCommand !== undefined && overrideCommand.length > 0
      ? { scriptName: "override", command: overrideCommand }
      : detectPackageScript(options.repoPath, options.scriptCandidates);

  if (detected === null) {
    return {
      gate: options.gate,
      passed: false,
      status: "skipped_no_runner",
      durationMs: Date.now() - startedAt,
      summary: options.missingRunnerSummary,
    };
  }

  const run = await runOracleCommand(options.repoPath, detected.command, {
    timeoutMs: options.timeoutMs,
  });

  const timeoutMs = options.timeoutMs ?? DEFAULT_ORACLE_TIMEOUT_MS;
  const passed = run.status === "pass";
  const summary =
    run.status === "pass"
      ? `${options.gate} passed`
      : run.status === "timeout"
        ? `${options.gate} timed out after ${timeoutMs}ms`
        : `${options.gate} failed with exit code ${run.exitCode ?? "null"}`;
  const details = run.output.trim().slice(0, 4000);

  return {
    gate: options.gate,
    passed,
    status: run.status,
    durationMs: run.durationMs,
    summary,
    command: run.command,
    exitCode: run.exitCode,
    ...(details.length > 0 ? { details } : {}),
  };
}
