import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function readRepoFile(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), "utf8");
}

describe("drop-in GitHub Actions", () => {
  it("exposes three separate status outputs from action.yml", () => {
    const action = readRepoFile("action.yml");

    expect(action).toContain("processed_status:");
    expect(action).toContain("review_verdict:");
    expect(action).toContain("auto_merge_eligible:");
    expect(action).not.toContain("sidecar_verified:");
  });

  it("keeps the generated verification workflow keyless and read-only", () => {
    const workflow = readRepoFile(".github/workflows/sidecar.yml");

    expect(workflow).toContain("pull_request:");
    expect(workflow).toContain("contents: read");
    expect(workflow).toContain("Run keyless Sidecar verification");
    expect(workflow).toContain("npm run sidecar -- verify");
    expect(workflow).not.toContain("OPENAI_API_KEY");
    expect(workflow).not.toContain("FIREWORKS_API_KEY");
  });

  it("supports the keyless verify command and keeps model-backed commands explicit", () => {
    const action = readRepoFile("action.yml");

    expect(action).toContain("verify \\");
    expect(action).toContain("inputs.command == 'verify'");
    expect(action).toContain("inputs.command == 'review'");
    expect(action).toContain("inputs.command == 'ci-fix'");
  });

  it("keeps action.yml portable on Ubuntu runners", () => {
    const action = readRepoFile("action.yml");

    expect(action).toContain('node-version: "22"');
    expect(action).toContain("npm ci --prefix");
    expect(action).toContain("github.action_path");
    expect(action).toContain("GH_TOKEN");
    expect(action).toContain("GITHUB_WORKSPACE");
    expect(action).not.toContain("powershell");
    expect(action).not.toContain(".ps1");
    expect(action).not.toContain("C:\\");
  });

  it("publishes a static landing page backed by the real live benchmark", () => {
    const landing = readRepoFile("docs/index.html");

    expect(landing).toContain("Verify AI code");
    expect(landing).toContain("npx -y @sandip-pathe/sidecar init --repo .");
    expect(landing).toContain("npx -y @sandip-pathe/sidecar verify --repo . --json");
    expect(landing).toContain("Install With Your Coding Agent");
    expect(landing).toContain("npx -y @sandip-pathe/sidecar mcp");
    expect(landing).toContain("COPY AGENT PROMPT");
    expect(landing).toContain("COPY MCP JSON");
    expect(landing).toContain("COPY CLI");
    expect(landing).toContain(
      '{"mcpServers":{"sidecar":{"command":"npx","args":["-y","@sandip-pathe/sidecar","mcp"]}}}',
    );
    expect(landing).toContain("Mira benchmark");
    expect(landing).toContain("2/2 (100%)");
    expect(landing).toContain("23,927");
    expect(landing).toContain("$0.0055");
    expect(landing).toContain("sample-report.html");
    expect(landing).toContain("CONTRIBUTING.md");
    expect(landing).toContain("MIT");
    expect(landing).toContain("assets/sidecar-logo.png");
    expect(landing).not.toContain("Pricing");
  });

  it("ships MIT license, ignores internal notes, and includes MCP config examples", () => {
    const gitignore = readRepoFile(".gitignore");
    const license = readRepoFile("LICENSE");

    expect(license).toContain("MIT License");
    expect(gitignore).toContain("docs/Gitar REA.md");
    expect(readRepoFile(".mcp.json")).toContain("sidecar");
    expect(readRepoFile(".cursor/mcp.json")).toContain("sidecar");
    expect(readRepoFile(".vscode/mcp.json")).toContain("sidecar");
  });
});
