import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { redactSecrets, redactValue } from "../redact.js";
import type {
  CrashRecoveryEntry,
  RunLogPaths,
  SonarQualityGate,
  TirionRunResult,
  WorkerMode,
} from "../types.js";

export type RunLoggerLevel = "INFO" | "WARN";

export type RunLoggerEcho = (level: RunLoggerLevel, message: string) => void;

export interface RunLoggerOptions {
  runsDir: string;
  now?: (() => Date) | undefined;
  echo?: RunLoggerEcho | undefined;
}

export function formatLogDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function safeData(value: unknown): unknown {
  return redactValue(value);
}

function stringifyData(value: unknown): string {
  const serialized = JSON.stringify(safeData(value));
  return serialized.length > 4000
    ? `${serialized.slice(0, 3997)}...`
    : serialized;
}

export class RunLogger {
  public readonly paths: RunLogPaths;
  private readonly now: () => Date;
  private readonly echo: RunLoggerEcho | undefined;

  public constructor(options: RunLoggerOptions) {
    this.now = options.now ?? (() => new Date());
    this.echo = options.echo;
    const date = formatLogDate(this.now());
    mkdirSync(options.runsDir, { recursive: true });
    this.paths = {
      human: join(options.runsDir, `sidecar-${date}.log`),
      jsonl: join(options.runsDir, `sidecar-${date}.jsonl`),
    };
  }

  public event(type: string, data: Record<string, unknown> = {}): void {
    const timestamp = this.now().toISOString();
    const event = safeData({ timestamp, type, data });
    appendFileSync(this.paths.jsonl, `${JSON.stringify(event)}\n`, "utf8");
    this.human("INFO", this.describeEvent(type, data));
  }

  public info(message: string): void {
    this.human("INFO", message);
  }

  public warn(message: string): void {
    this.human("WARN", message);
  }

  public shiftStarted(input: {
    shiftId: string;
    repoPath: string;
    workerMode: WorkerMode;
  }): void {
    this.event("shift_started", input);
  }

  public cycleHeartbeat(input: {
    cycle: number;
    elapsedMs: number;
    fixed: number;
    quarantined: number;
    sonarStatus?: string | undefined;
  }): void {
    this.event("cycle_heartbeat", {
      cycle: input.cycle,
      elapsedMs: input.elapsedMs,
      fixed: input.fixed,
      quarantined: input.quarantined,
      ...(input.sonarStatus === undefined
        ? {}
        : { sonarStatus: input.sonarStatus }),
    });
  }

  public handoff(
    from: "Scout" | "Mechanic" | "Gatekeeper" | "Reporter",
    to: "Scout" | "Mechanic" | "Gatekeeper" | "Reporter",
    issueId: string,
  ): void {
    this.event("agent_handoff", { from, to, issueId });
  }

  public handoffChain(issueId: string): void {
    this.event("agent_handoff_chain", {
      chain: "Scout -> Mechanic -> Gatekeeper",
      issueId,
    });
  }

  public tirionExecution(issueId: string, result: TirionRunResult): void {
    this.event("tirion_execution", {
      issueId,
      status: result.status,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      timedOut: result.timedOut,
      workerMode: result.workerMode,
      stdout: result.stdout.slice(0, 500),
      stderr: result.stderr.slice(0, 500),
    });
  }

  public sonarGate(gate: SonarQualityGate, issueId?: string): void {
    if (!gate.configured) {
      return;
    }
    this.event("sonar_gate", {
      ...(issueId === undefined ? {} : { issueId }),
      configured: gate.configured,
      status: gate.status,
      passed: gate.passed,
      issueDelta: gate.issueDelta ?? null,
      conditions: gate.conditions,
      error: gate.error ?? null,
    });
  }

  public crashResume(entry: CrashRecoveryEntry): void {
    this.event("crash_resume", { ...entry });
  }

  public shiftSummary(input: {
    shiftId: string;
    cycles: number;
    fixed: number;
    quarantined: number;
    sonarStatus?: string | undefined;
    issueDelta?: number | null | undefined;
    reportMarkdown: string;
    reportHtml: string;
  }): void {
    this.event("shift_summary", {
      shiftId: input.shiftId,
      cycles: input.cycles,
      fixed: input.fixed,
      quarantined: input.quarantined,
      ...(input.sonarStatus === undefined
        ? {}
        : { sonarStatus: input.sonarStatus }),
      ...(input.issueDelta === undefined
        ? {}
        : { issueDelta: input.issueDelta }),
      reportMarkdown: input.reportMarkdown,
      reportHtml: input.reportHtml,
    });
  }

  private describeEvent(
    type: string,
    data: Record<string, unknown>,
  ): string {
    switch (type) {
      case "shift_started":
        return `SHIFT_STARTED shift=${String(data.shiftId)} repo=${String(data.repoPath)} worker=${String(data.workerMode)}`;
      case "cycle_heartbeat":
        return `CYCLE_HEARTBEAT cycle=${String(data.cycle)} elapsedMs=${String(data.elapsedMs)} fixed=${String(data.fixed)} quarantined=${String(data.quarantined)}${data.sonarStatus === undefined ? "" : ` sonar=${String(data.sonarStatus)}`}`;
      case "agent_handoff":
        return `AGENT_HANDOFF ${String(data.from)} -> ${String(data.to)} issue=${String(data.issueId)}`;
      case "agent_handoff_chain":
        return `AGENT_HANDOFF_CHAIN ${String(data.chain)} issue=${String(data.issueId)}`;
      case "tirion_execution":
        return `TIRION issue=${String(data.issueId)} status=${String(data.status)} exit=${String(data.exitCode)} durationMs=${String(data.durationMs)} worker=${String(data.workerMode)}`;
      case "sonar_gate":
        return `SONAR_GATE issue=${String(data.issueId ?? "-")} status=${String(data.status)} passed=${String(data.passed)} issueDelta=${String(data.issueDelta ?? "n/a")}`;
      case "crash_resume": {
        const stopped = `STOPPED_AT ${String(data.stoppedAt)} at step ${String(data.step)} (${String(data.stepIndex)} of ${String(data.totalSteps)})`;
        const resumed =
          data.resumedAt === undefined
            ? ""
            : ` -> RESUMED_AT ${String(data.resumedAt)} step ${String(data.stepIndex)} of ${String(data.totalSteps)}`;
        return `${stopped}${resumed}`;
      }
      case "shift_summary":
        return `SHIFT_SUMMARY shift=${String(data.shiftId)} cycles=${String(data.cycles)} fixed=${String(data.fixed)} quarantined=${String(data.quarantined)}${data.sonarStatus === undefined ? "" : ` sonar=${String(data.sonarStatus)} issueDelta=${String(data.issueDelta ?? "n/a")}`}`;
      case "cycle_failed":
        return `CYCLE_FAILED cycle=${String(data.cycle)} error=${String(data.error)}`;
      default:
        return `${type.toUpperCase()} ${stringifyData(data)}`;
    }
  }

  private human(level: string, message: string): void {
    const timestamp = this.now().toISOString();
    const safeMessage = redactSecrets(message);
    appendFileSync(
      this.paths.human,
      `[${timestamp}] [${level}] ${safeMessage}\n`,
      "utf8",
    );

    if (this.echo !== undefined) {
      this.echo(level === "WARN" ? "WARN" : "INFO", safeMessage);
    }
  }
}
