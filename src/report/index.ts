import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderHtmlReport } from "./html.js";
import { renderMarkdownReport } from "./markdown.js";
import type { ShiftState } from "../types.js";

export const MORNING_REPORT_FILE = "MORNING_REPORT.md";
export const MORNING_REPORT_HTML_FILE = "morning-report.html";

export function renderDualMorningReport(state: ShiftState): {
  markdown: string;
  html: string;
} {
  return {
    markdown: renderMarkdownReport(state),
    html: renderHtmlReport(state),
  };
}

export function writeDualMorningReport(
  runDir: string,
  state: ShiftState,
): { markdownPath: string; htmlPath: string } {
  const { markdown, html } = renderDualMorningReport(state);
  const markdownPath = join(runDir, MORNING_REPORT_FILE);
  const htmlPath = join(runDir, MORNING_REPORT_HTML_FILE);

  mkdirSync(runDir, { recursive: true });
  writeFileSync(markdownPath, `${markdown}\n`, "utf8");
  writeFileSync(htmlPath, html, "utf8");

  return { markdownPath, htmlPath };
}
