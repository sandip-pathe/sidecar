import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { renderHtmlReport } from "./html.js";
import { renderMarkdownReport } from "./markdown.js";
import type { ReportRenderOptions } from "./model.js";
import type { ShiftState } from "../types.js";

export {
  buildMorningReportSummary,
  buildWebhookPayload,
  deliverMorningReportWebhook,
} from "./webhook.js";

export const MORNING_REPORT_FILE = "MORNING_REPORT.md";
export const MORNING_REPORT_HTML_FILE = "morning-report.html";

export function renderDualMorningReport(
  state: ShiftState,
  options: ReportRenderOptions = {},
): {
  markdown: string;
  html: string;
} {
  return {
    markdown: renderMarkdownReport(state, options),
    html: renderHtmlReport(state, options),
  };
}

export function writeDualMorningReport(
  runDir: string,
  state: ShiftState,
): { markdownPath: string; htmlPath: string } {
  const markdownPath = join(runDir, MORNING_REPORT_FILE);
  const htmlPath = join(runDir, MORNING_REPORT_HTML_FILE);
  const { markdown, html } = renderDualMorningReport(state, {
    reportPath: markdownPath,
  });

  mkdirSync(runDir, { recursive: true });
  writeFileSync(markdownPath, `${markdown}\n`, "utf8");
  writeFileSync(htmlPath, html, "utf8");

  return { markdownPath, htmlPath };
}

// Newest checkpoint wins so `sidecar report` (no --shift) means "the latest
// shift", i.e. the one from last night.
export function findLatestShiftDir(runsDir: string): string | null {
  if (!existsSync(runsDir)) {
    return null;
  }

  let latest: { dir: string; mtimeMs: number } | null = null;

  for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }

    const statePath = join(runsDir, entry.name, "state.json");
    if (!existsSync(statePath)) {
      continue;
    }

    const mtimeMs = statSync(statePath).mtimeMs;
    if (latest === null || mtimeMs > latest.mtimeMs) {
      latest = { dir: join(runsDir, entry.name), mtimeMs };
    }
  }

  return latest?.dir ?? null;
}

function reportOpenCommand(
  htmlPath: string,
): { command: string; args: string[] } {
  if (process.platform === "win32") {
    const command =
      process.env.ComSpec ?? join("C:\\Windows", "System32", "cmd.exe");
    return { command, args: ["/c", "start", "", htmlPath] };
  }

  if (process.platform === "darwin") {
    return { command: "/usr/bin/open", args: [htmlPath] };
  }

  return { command: "/usr/bin/xdg-open", args: [htmlPath] };
}

export function openReportInBrowser(
  htmlPath: string,
  run: (
    command: string,
    args: string[],
  ) => { status: number | null } = (command, args) =>
    spawnSync(command, args, { stdio: "ignore" }),
): boolean {
  const { command, args } = reportOpenCommand(htmlPath);

  return run(command, args).status === 0;
}
