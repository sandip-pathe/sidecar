import { describe, expect, it } from "vitest";
import {
  attachPullRequestToFixedBranches,
  openOrUpdatePullRequest,
  pullRequestUrl,
  renderPullRequestBody,
  type CommandOutcome,
  type CommandRunner,
} from "../src/github/pr.js";
import type { FixedBranch, OracleResult } from "../src/types.js";

const oracleGate: OracleResult = {
  gate: "tests",
  passed: true,
  status: "pass",
  durationMs: 11,
  summary: "All tests passed",
};

function makeFixed(overrides: Partial<FixedBranch> = {}): FixedBranch {
  return {
    issueId: "issue-1",
    branch: "sidecar/issue-1",
    commitSha: "abc123",
    filesChanged: 2,
    costUsd: 0.01,
    latencyMs: 42,
    oracleResults: [
      oracleGate,
      {
        gate: "typecheck",
        passed: true,
        status: "pass",
        durationMs: 21,
        summary: "tsc clean",
      },
      {
        gate: "lint",
        passed: true,
        status: "pass",
        durationMs: 31,
        summary: "eslint clean",
      },
      {
        gate: "blast_radius",
        passed: true,
        status: "pass",
        durationMs: 41,
        summary: "No callers broken",
      },
      {
        gate: "slop_detector",
        passed: true,
        status: "pass",
        durationMs: 51,
        summary: "No new slop findings",
      },
    ],
    ...overrides,
  };
}

type RecordedCall = { command: string; args: readonly string[] };

interface ScriptedResponse {
  match: (command: string, args: readonly string[]) => boolean;
  outcome: CommandOutcome;
}

function fakeRunner(
  responses: ScriptedResponse[],
  calls: RecordedCall[] = [],
): CommandRunner {
  return {
    async run(command, args) {
      calls.push({ command, args });
      const hit = responses.find((response) =>
        response.match(command, args),
      );

      if (hit === undefined) {
        throw new Error(
          `unexpected command: ${command} ${args.join(" ")}`,
        );
      }

      return hit.outcome;
    },
  };
}

function ok(stdout = ""): CommandOutcome {
  return { exitCode: 0, stdout, stderr: "" };
}

function fail(stderr: string): CommandOutcome {
  return { exitCode: 1, stdout: "", stderr };
}

const repoPath = "D:/repo";

const ghVersion: ScriptedResponse = {
  match: (command, args) =>
    command === "gh" && args.length === 1 && args[0] === "--version",
  outcome: ok("gh version 2.40.0"),
};

const gitPushOk: ScriptedResponse = {
  match: (command, args) => command === "git" && args[0] === "push",
  outcome: ok(),
};

const ghPrListEmpty: ScriptedResponse = {
  match: (command, args) =>
    command === "gh" && args[0] === "pr" && args[1] === "list",
  outcome: ok("[]"),
};

function ghPrCreate(url: string): ScriptedResponse {
  return {
    match: (command, args) =>
      command === "gh" && args[0] === "pr" && args[1] === "create",
    outcome: ok(url),
  };
}

function ghPrView(json: string): ScriptedResponse {
  return {
    match: (command, args) =>
      command === "gh" && args[0] === "pr" && args[1] === "view",
    outcome: ok(json),
  };
}

describe("pull request body", () => {
  it("renders the five-oracle verification table and fix metadata", () => {
    const body = renderPullRequestBody(makeFixed(), "main");

    expect(body).toContain("Sidecar proven fix");
    expect(body).toContain("sidecar/issue-1");
    expect(body).toContain("abc123");
    expect(body).toContain("`main`");
    expect(body).toContain("5/5 deterministic oracle gates passed");
    expect(body).toContain("| tests | PASS | All tests passed | 11ms |");
    expect(body).toContain("| slop_detector | PASS |");
    expect(body).toContain("Merge only after human review");
  });
});

describe("openOrUpdatePullRequest", () => {
  it("degrades gracefully when gh is unavailable", async () => {
    const calls: RecordedCall[] = [];
    const runner = fakeRunner(
      [
        {
          match: (command, args) =>
            command === "gh" &&
            args.length === 1 &&
            args[0] === "--version",
          outcome: fail("gh: command not found"),
        },
      ],
      calls,
    );

    const result = await openOrUpdatePullRequest(makeFixed(), {
      repoPath,
      runner,
    });

    expect(result).toEqual({
      status: "unavailable",
      reason: "gh CLI is not installed or not authenticated",
    });
    expect(pullRequestUrl(result)).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it("reports failure without throwing when git push fails", async () => {
    const calls: RecordedCall[] = [];
    const runner = fakeRunner(
      [
        ghVersion,
        {
          match: (command, args) =>
            command === "git" && args[0] === "push",
          outcome: fail("remote rejected"),
        },
      ],
      calls,
    );

    const result = await openOrUpdatePullRequest(makeFixed(), {
      repoPath,
      runner,
    });

    expect(result.status).toBe("failed");
    expect(result.reason).toContain("git push failed");
    expect(result.reason).toContain("remote rejected");
    expect(pullRequestUrl(result)).toBeUndefined();
    expect(calls.map((call) => call.command)).toEqual(["gh", "git"]);
  });

  it("creates a PR and captures its URL when none is open", async () => {
    const calls: RecordedCall[] = [];
    const runner = fakeRunner(
      [
        ghVersion,
        gitPushOk,
        ghPrListEmpty,
        ghPrCreate("https://github.com/acme/repo/pull/12"),
      ],
      calls,
    );

    const result = await openOrUpdatePullRequest(makeFixed(), {
      repoPath,
      runner,
    });

    expect(result).toEqual({
      status: "created",
      url: "https://github.com/acme/repo/pull/12",
    });

    const create = calls.find(
      (call) => call.command === "gh" && call.args[0] === "pr" && call.args[1] === "create",
    );
    expect(create).toBeDefined();
    expect(create?.args).toContain("--head");
    expect(create?.args).toContain("sidecar/issue-1");
    expect(create?.args).toContain("--base");
    expect(create?.args).toContain("main");
    const bodyIndex = create?.args.indexOf("--body");
    expect(typeof bodyIndex).toBe("number");
    expect(create?.args[Number(bodyIndex) + 1]).toContain("slop_detector");
  });

  it("updates the existing PR body when one is already open", async () => {
    const calls: RecordedCall[] = [];
    const runner = fakeRunner(
      [
        ghVersion,
        {
          match: (command, args) => command === "git" && args[0] === "push",
          outcome: ok(),
        },
        {
          match: (command, args) =>
            command === "gh" && args[0] === "pr" && args[1] === "list",
          outcome: ok(
            '[{"number":7,"url":"https://github.com/acme/repo/pull/7"}]',
          ),
        },
        {
          match: (command, args) =>
            command === "gh" && args[0] === "pr" && args[1] === "edit",
          outcome: ok(),
        },
      ],
      calls,
    );

    const result = await openOrUpdatePullRequest(makeFixed(), {
      repoPath,
      runner,
    });

    expect(result).toEqual({
      status: "updated",
      url: "https://github.com/acme/repo/pull/7",
    });

    const edit = calls.find(
      (call) => call.command === "gh" && call.args[0] === "pr" && call.args[1] === "edit",
    );
    expect(edit?.args).toContain("7");
    const bodyIndex = edit?.args.indexOf("--body");
    expect(typeof bodyIndex).toBe("number");
    expect(edit?.args[Number(bodyIndex) + 1]).toContain("Sidecar proven fix");
    expect(
      calls.some(
        (call) =>
          call.command === "gh" &&
          call.args[0] === "pr" &&
          call.args[1] === "create",
      ),
    ).toBe(false);
  });

  it("falls back to gh pr view and parses the JSON URL cleanly", async () => {
    const runner = fakeRunner([
      ghVersion,
      gitPushOk,
      ghPrListEmpty,
      ghPrCreate(""),
      ghPrView('{"url":"https://github.com/acme/repo/pull/9"}'),
    ]);

    const result = await openOrUpdatePullRequest(makeFixed(), {
      repoPath,
      runner,
    });

    expect(result).toEqual({
      status: "created",
      url: "https://github.com/acme/repo/pull/9",
    });
  });
});

describe("attachPullRequestToFixedBranches", () => {
  it("attaches URLs only to branches without one and keeps the rest", async () => {
    const calls: RecordedCall[] = [];
    const runner = fakeRunner(
      [
        ghVersion,
        gitPushOk,
        ghPrListEmpty,
        ghPrCreate("https://github.com/acme/repo/pull/30"),
      ],
      calls,
    );

    const withUrl = makeFixed({
      issueId: "issue-done",
      branch: "sidecar/issue-done",
      prUrl: "https://github.com/acme/repo/pull/20",
    });
    const withoutUrl = makeFixed();

    const attached = await attachPullRequestToFixedBranches(
      [withUrl, withoutUrl],
      { repoPath, runner },
    );

    expect(attached[0]).toBe(withUrl);
    const second = attached[1];
    expect(second?.prUrl).toBe("https://github.com/acme/repo/pull/30");
    expect(
      calls.some(
        (call) =>
          call.command === "git" && call.args.includes("sidecar/issue-done"),
      ),
    ).toBe(false);
  });

  it("leaves branches untouched when gh is unavailable", async () => {
    const branches = [makeFixed(), makeFixed({ issueId: "issue-2", branch: "sidecar/issue-2" })];
    const runner = fakeRunner([
      {
        match: (command, args) =>
          command === "gh" &&
          args.length === 1 &&
          args[0] === "--version",
        outcome: fail("not installed"),
      },
    ]);

    const attached = await attachPullRequestToFixedBranches(branches, {
      repoPath,
      runner,
    });

    expect(attached).toEqual(branches);
  });
});
