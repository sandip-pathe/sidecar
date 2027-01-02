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
