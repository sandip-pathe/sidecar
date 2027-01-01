import { appendFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { redactSecrets } from "./redact.js";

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
  const missingModelKey = /(?:set|missing|provide|required|not configured).{0,100}(?:api[_ -]?key|API_KEY)|(?:api[_ -]?key|API_KEY).{0,100}(?:missing|required|not configured|not set)/i.test(detail);
  if (missingModelKey) {
    const names = detail.match(/\b[A-Z][A-Z0-9_]*API_KEY\b/g) ?? [];
    const keyName = names.length > 0 ? names.join(" or ") : "the provider API key";
    hints.push(`Set ${keyName} in this repo's .env and retry. Keep the value private; \`sidecar verify --repo . --json\` and \`sidecar demo\` do not need a model key.`);
  }
  if (/timeout|timed out|ETIMEDOUT|ECONNABORTED|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT/i.test(detail)) {
    hints.push(`Check network and provider availability, then retry. Use \`sidecar verify --repo . --timeout-ms 300000\` for verification timeouts; see \`sidecar ${command} --help\` for this command's timeout options.`);
  }
  if (/unsupported (?:language|toolchain|runtime)|no (?:test|lint|typecheck) script found|no .*runner|no .*script found|spawn .*ENOENT|command not found/i.test(detail)) {
    hints.push('No default runner was detected. Add the needed package.json scripts or pass `sidecar verify --repo . --test-cmd "<test command>" --typecheck-cmd "<typecheck command>" --lint-cmd "<lint command>"`.');
  }
  return hints;
}

export function redactCliDiagnostic(message: string): string {
  return redactSecrets(message)
    .replace(/\b([A-Z0-9_]*(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)[A-Z0-9_]*)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1=[REDACTED]")
    .replace(/[\r\n]+/g, " ");
}

export function getVerifyOracleHints(
  oracles: readonly { gate: string; status: string }[],
): string[] {
  const flags: Record<string, string> = {
    tests: "--test-cmd",
    typecheck: "--typecheck-cmd",
    lint: "--lint-cmd",
  };
  const hints: string[] = [];
  for (const oracle of oracles) {
    const flag = flags[oracle.gate];
    if (oracle.status === "skipped_no_runner" && flag !== undefined) {
      hints.push(`No ${oracle.gate} runner was detected. Add its package.json script or pass \`${flag} "<command>"\`; see \`sidecar verify --help\`.`);
    } else if (oracle.status === "timeout") {
      hints.push("An oracle timed out. Check its command or network, then retry with `sidecar verify --repo . --timeout-ms 300000`.");
    }
  }
  return hints;
}
