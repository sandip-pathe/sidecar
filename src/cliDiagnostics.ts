import { appendFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

const SAFE_ERROR_CLASSES = new Set([
  "AbortError", "AggregateError", "CommanderError", "Error", "EvalError",
  "RangeError", "ReferenceError", "SyntaxError", "TimeoutError", "TypeError",
  "URIError", "ZodError",
]);

function errorMetadata(error: unknown): { errorClass: string } | { errorCode: string } {
  if (
    typeof error === "object" && error !== null && "code" in error &&
    typeof error.code === "string" && /^[A-Z][A-Z0-9_]{0,39}$/.test(error.code)
  ) {
    return { errorCode: error.code };
  }
  const className = error instanceof Error ? error.constructor.name : "UnknownError";
  return { errorClass: SAFE_ERROR_CLASSES.has(className) ? className : "Error" };
}

export function writeVerboseDiagnostic(
  error: unknown,
  command: string,
  exitStatus: number,
  cwd: string,
  enabled: boolean,
): boolean {
  if (!enabled) return false;
  const logDirectory = resolve(cwd, ".sidecar", "logs");
  const record = { timestamp: new Date().toISOString(), command, ...errorMetadata(error), exitStatus };
  try {
    mkdirSync(logDirectory, { recursive: true });
    appendFileSync(resolve(logDirectory, "sidecar.log"), `${JSON.stringify(record)}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

export function getCliErrorHints(error: unknown, command: string): string[] {
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const hints: string[] = [];
  if (/not a git repository|fatal:.*repository.*not found/i.test(detail)) {
    const invocation = command === "root" ? "sidecar <command> --repo <path>" : `sidecar ${command} --repo <path>`;
    hints.push(`This command needs a Git repository. Use \`${invocation}\` or initialize one with \`git -C <path> init\`.`);
  }
  if (command !== "verify" && /dirty working tree/i.test(detail)) {
    hints.push('Run `git status`, then commit with `git add <paths> && git commit -m "message"` or stash with `git stash push -m "before Sidecar"`. Read-only `sidecar verify --repo . --json` works on dirty trees.');
  }
  return hints;
}
