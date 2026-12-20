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
});
