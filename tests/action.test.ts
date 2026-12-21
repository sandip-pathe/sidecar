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

  it("supports pull_request, failed workflow_run, and issue_comment triggers", () => {
    const workflow = readRepoFile("examples/sidecar-pr.yml");

    expect(workflow).toContain("pull_request:");
    expect(workflow).toContain("workflow_run:");
    expect(workflow).toContain("issue_comment:");
    expect(workflow).toContain("conclusion == 'failure'");
    expect(workflow).toContain("@sidecar fix CI");
    expect(workflow).toContain("SIDECAR_APP_TOKEN");
    expect(workflow).toContain(
      "The default GITHUB_TOKEN does not trigger new workflow runs after a push",
    );
  });

  it("caps the overnight runner at six hours with until-complete", () => {
    const workflow = readRepoFile("examples/sidecar-nightly.yml");

    expect(workflow).toContain("--until-complete");
    expect(workflow).toContain("--max-hours 6");
    expect(workflow).toContain("--max-cost-usd");
    expect(workflow).toContain("timeout-minutes: 360");
  });

  it("wires the live PR workflow to action.yml and publishes all three signals", () => {
    const workflow = readRepoFile(".github/workflows/sidecar-pr.yml");

    expect(workflow).toContain("pull_request:");
    expect(workflow).toContain("uses: ./action.yml");
    expect(workflow).toContain("processed_status");
    expect(workflow).toContain("review_verdict");
    expect(workflow).toContain("auto_merge_eligible");
    expect(workflow).toContain("FIREWORKS_API_KEY");
    expect(workflow).toContain("NEXUS_API_KEY");
    expect(workflow).toContain("GITHUB_STEP_SUMMARY");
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
    expect(landing).toContain("2/4 (50%)");
    expect(landing).toContain("0/4 (0%)");
    expect(landing).toContain("17,947");
    expect(landing).toContain("$0.0197");
    expect(landing).toContain("Mira benchmark");
    expect(landing).toContain("2/2 (100%)");
    expect(landing).toContain("23,927");
    expect(landing).toContain("$0.0055");
    expect(landing).toContain("sample-report.html");
    expect(landing).toContain("CONTRIBUTING.md");
    expect(landing).toContain("MIT");
    expect(landing).toContain("$49");
    expect(landing).toContain("Pricing");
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
