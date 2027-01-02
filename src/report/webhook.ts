import { redactSecrets } from "../redact.js";
import type { ShiftState } from "../types.js";
import { deriveNeedsYouItems } from "./model.js";

export interface WebhookDeliveryOptions {
  url?: string | undefined;
  state: ShiftState;
  fetchImpl?: typeof fetch | undefined;
  timeoutMs?: number | undefined;
}

export interface WebhookDeliveryResult {
  delivered: boolean;
  status?: number | undefined;
  error?: string | undefined;
  payload?: Record<string, string> | undefined;
}

function sonarSummary(state: ShiftState): string {
  const sonar = state.sonar;

  if (sonar === undefined || !sonar.configured) {
    return "SonarQube: NOT CONFIGURED";
  }

  const delta =
    sonar.issueDelta === undefined
      ? "n/a"
      : `${sonar.issueDelta > 0 ? "+" : ""}${sonar.issueDelta}`;
  return `SonarQube: ${sonar.passed ? "PASSED" : "FAILED"} (issue delta ${delta})`;
}

export function buildMorningReportSummary(state: ShiftState): string {
  const fixedIds = state.fixedBranches.map((fixed) => fixed.issueId);
  const quarantinedIds = state.quarantined.map((entry) => entry.issueId);
  const lines = [
    `Sidecar Morning Report - ${state.shiftId}`,
    `Cycles: ${state.cyclesRun ?? 1}`,
    ...(state.sonar?.configured === true ? [sonarSummary(state)] : []),
    `Fixed (${fixedIds.length}): ${fixedIds.length > 0 ? fixedIds.join(", ") : "none"}`,
    `Quarantined (${quarantinedIds.length}): ${quarantinedIds.length > 0 ? quarantinedIds.join(", ") : "none"}`,
  ];

  if (state.crashRecovery !== undefined && state.crashRecovery.length > 0) {
    const latest = state.crashRecovery[state.crashRecovery.length - 1];
    if (latest !== undefined) {
      lines.push(
        `Crash recovery: STOPPED_AT ${latest.stoppedAt} -> RESUMED_AT ${latest.resumedAt ?? "pending"} (step ${latest.stepIndex} of ${latest.totalSteps})`,
      );
    }
  }

  const needsYou = deriveNeedsYouItems(state);
  if (needsYou.length > 0) {
    lines.push(`Needs you: ${needsYou.join(" | ")}`);
  }

  return lines.join("\n");
}

export function buildWebhookPayload(
  url: string,
  summary: string,
): Record<string, string> {
  const hostname = new URL(url).hostname.toLowerCase();

  if (hostname.endsWith("discord.com") || hostname.endsWith("discordapp.com")) {
    return { content: summary };
  }

  if (hostname === "hooks.slack.com") {
    return { text: summary };
  }

  return { text: summary, content: summary };
}

export async function deliverMorningReportWebhook(
  options: WebhookDeliveryOptions,
): Promise<WebhookDeliveryResult> {
  const url = options.url?.trim();

  if (url === undefined || url.length === 0) {
    return { delivered: false };
  }

  const summary = buildMorningReportSummary(options.state);
  const fetchImpl = options.fetchImpl ?? fetch;
  let payload: Record<string, string>;

  try {
    payload = buildWebhookPayload(url, summary);
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });

    if (!response.ok) {
      return {
        delivered: false,
        status: response.status,
        error: `Webhook returned HTTP ${response.status}`,
        payload,
      };
    }

    return {
      delivered: true,
      status: response.status,
      payload,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      delivered: false,
      error: redactSecrets(message),
    };
  }
}
