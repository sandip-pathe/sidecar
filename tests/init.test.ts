import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MCP_CONFIG_TARGETS,
  SIDECAR_AGENTS_MARKER,
  SIDECAR_HOOK_MARKER,
  detectMcpAgent,
  runInit,
} from "../src/init.js";
import {
  SHIFT_CONFIG_RELATIVE_PATH,
  readShiftConfig,
} from "../src/shiftConfig.js";
import { cleanupTempDir, createTempDir, writeRepoFile } from "./helpers.js";

const temporaryDirs: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirs.splice(0)) {
    cleanupTempDir(directory);
  }
});

describe("sidecar init", () => {
  it("creates safe config defaults, workflow, and appends to an existing AGENTS.md", () => {
    const repoPath = createTempDir("sidecar-init-");
    temporaryDirs.push(repoPath);
    writeRepoFile(
      repoPath,
      "AGENTS.md",
      "# My agents\n\nKeep my custom rules.\n",
    );

    const result = runInit({ repoPath });

    expect(result.created).toEqual(
      expect.arrayContaining([
        ".sidecar/config/apply.md",
        ".sidecar/config/approve.md",
        ".sidecar/config/merge.md",
        ".sidecar/config/risk.md",
        ".github/workflows/sidecar.yml",
      ]),
    );
    expect(result.agentsUpdated).toBe(true);
    expect(result.agentsCreated).toBe(false);

    const agents = readFileSync(join(repoPath, "AGENTS.md"), "utf8");
    expect(agents).toContain("Keep my custom rules.");
    expect(agents).toContain(SIDECAR_AGENTS_MARKER);
    expect(agents).toContain("## Verify with Sidecar");
    expect(agents).toContain(
      "npx -y @sandip-pathe/sidecar verify --repo . --json",
    );

    const mergePolicy = readFileSync(
      join(repoPath, ".sidecar/config/merge.md"),
      "utf8",
    );
    expect(mergePolicy).toContain("auto-merge: disabled");
    expect(existsSync(join(repoPath, ".github/workflows/sidecar.yml"))).toBe(
      true,
    );
    const workflow = readFileSync(
      join(repoPath, ".github/workflows/sidecar.yml"),
      "utf8",
    );
    expect(workflow).toContain("command: verify");
    expect(workflow).toContain("contents: read");
    expect(workflow).not.toContain("OPENAI_API_KEY");
  });

  it("creates AGENTS.md when absent and is idempotent on rerun", () => {
    const repoPath = createTempDir("sidecar-init-idempotent-");
    temporaryDirs.push(repoPath);

    const first = runInit({ repoPath });

    expect(first.agentsCreated).toBe(true);
    expect(first.created).toContain("AGENTS.md");

    const agentsAfterFirst = readFileSync(
      join(repoPath, "AGENTS.md"),
      "utf8",
    );
    const second = runInit({ repoPath });

    expect(second.created).toEqual([]);
    expect(second.agentsUpdated).toBe(false);
    expect(second.skipped).toContain("AGENTS.md");
    expect(readFileSync(join(repoPath, "AGENTS.md"), "utf8")).toBe(
      agentsAfterFirst,
    );
  });

  it("never overwrites existing config or workflow files", () => {
    const repoPath = createTempDir("sidecar-init-existing-");
    temporaryDirs.push(repoPath);
    writeRepoFile(repoPath, ".sidecar/config/merge.md", "custom merge\n");
    writeRepoFile(
      repoPath,
      ".github/workflows/sidecar.yml",
      "custom workflow\n",
    );

    const result = runInit({ repoPath });

    expect(readFileSync(join(repoPath, ".sidecar/config/merge.md"), "utf8")).toBe(
      "custom merge\n",
    );
    expect(
      readFileSync(join(repoPath, ".github/workflows/sidecar.yml"), "utf8"),
    ).toBe("custom workflow\n");
    expect(result.skipped).toContain(".sidecar/config/merge.md");
    expect(result.skipped).toContain(".github/workflows/sidecar.yml");
  });

  it("writes .sidecar/config/shift.md with defaults and keeps saved answers", () => {
    const repoPath = createTempDir("sidecar-init-shift-");
    temporaryDirs.push(repoPath);

    const first = runInit({
      repoPath,
      shiftConfig: {
        maxWindowHours: 4,
        maxBudgetUsd: 3,
        reserveUsd: 0.25,
        worker: "api",
        sonar: true,
      },
    });

    expect(first.shiftConfigWritten).toBe(true);
    expect(first.created).toContain(SHIFT_CONFIG_RELATIVE_PATH);
    expect(readShiftConfig(repoPath)).toEqual(first.shiftConfig);

    const second = runInit({ repoPath });

    expect(second.shiftConfigWritten).toBe(false);
    expect(second.skipped).toContain(SHIFT_CONFIG_RELATIVE_PATH);
    expect(readShiftConfig(repoPath)?.maxWindowHours).toBe(4);
    expect(readShiftConfig(repoPath)?.worker).toBe("api");
  });
});

describe("sidecar init --hook", () => {
  it("installs .git/hooks/pre-push that runs sidecar verify and is idempotent", () => {
    const repoPath = createTempDir("sidecar-init-hook-");
    temporaryDirs.push(repoPath);
    writeRepoFile(repoPath, ".git/HEAD", "ref: refs/heads/main\n");

    const first = runInit({ repoPath, hook: true });

    expect(first.hookPath).toBe(".git/hooks/pre-push");
    expect(first.hookInstalled).toBe(true);
    expect(first.created).toContain(".git/hooks/pre-push");
    const hook = readFileSync(join(repoPath, ".git/hooks/pre-push"), "utf8");
    expect(hook).toContain(SIDECAR_HOOK_MARKER);
    expect(hook).toContain("sidecar verify --repo . --json");
    expect(hook.startsWith("#!/bin/sh")).toBe(true);

    const second = runInit({ repoPath, hook: true });

    expect(second.skipped).toContain(".git/hooks/pre-push");
    expect(second.hookInstalled).toBe(true);
    expect(readFileSync(join(repoPath, ".git/hooks/pre-push"), "utf8")).toBe(
      hook,
    );
  });

  it("never overwrites a user's own pre-push hook and reports it as not installed", () => {
    const repoPath = createTempDir("sidecar-init-hook-custom-");
    temporaryDirs.push(repoPath);
    writeRepoFile(repoPath, ".git/HEAD", "ref: refs/heads/main\n");
    writeRepoFile(
      repoPath,
      ".git/hooks/pre-push",
      "#!/bin/sh\necho my own checks\n",
    );

    const result = runInit({ repoPath, hook: true });

    expect(result.hookPath).toBe(".git/hooks/pre-push");
    expect(result.hookInstalled).toBe(false);
    expect(result.skipped).toContain(".git/hooks/pre-push");
    expect(readFileSync(join(repoPath, ".git/hooks/pre-push"), "utf8")).toBe(
      "#!/bin/sh\necho my own checks\n",
    );
  });

  it("adds Sidecar runtime entries to .gitignore without removing existing lines", () => {
    const repoPath = createTempDir("sidecar-init-gitignore-");
    temporaryDirs.push(repoPath);
    writeRepoFile(repoPath, ".gitignore", "node_modules/\n.env\n");

    const first = runInit({ repoPath });

    expect(first.gitignoreUpdated).toBe(true);
    expect(first.created).not.toContain(".gitignore");
    const gitignore = readFileSync(join(repoPath, ".gitignore"), "utf8");
    expect(gitignore).toContain("node_modules/");
    expect(gitignore).toContain("\nruns/\n");
    expect(gitignore).toContain(".sidecar/state/");
    expect(gitignore).toContain(".sidecar/memory/");
    expect(gitignore).toContain(".sidecar/logs/");

    const second = runInit({ repoPath });

    expect(second.gitignoreUpdated).toBe(false);
    expect(readFileSync(join(repoPath, ".gitignore"), "utf8")).toBe(gitignore);
  });

  it("creates .gitignore when the repo has none", () => {
    const repoPath = createTempDir("sidecar-init-gitignore-new-");
    temporaryDirs.push(repoPath);

    const result = runInit({ repoPath });

    expect(result.created).toContain(".gitignore");
    const gitignore = readFileSync(join(repoPath, ".gitignore"), "utf8");
    expect(gitignore).toContain("runs/");
    expect(gitignore).toContain(".sidecar/state/");
  });

  it("does nothing when the repo has no .git directory", () => {
    const repoPath = createTempDir("sidecar-init-hook-nogit-");
    temporaryDirs.push(repoPath);

    const result = runInit({ repoPath, hook: true });

    expect(result.hookPath).toBeNull();
    expect(result.hookInstalled).toBe(false);
    expect(result.created).not.toContain(".git/hooks/pre-push");
  });
});

describe("sidecar init --mcp", () => {
  it("detects the agent from repo markers", () => {
    const claudeRepo = createTempDir("sidecar-mcp-claude-");
    const cursorRepo = createTempDir("sidecar-mcp-cursor-");
    const vscodeRepo = createTempDir("sidecar-mcp-vscode-");
    temporaryDirs.push(claudeRepo, cursorRepo, vscodeRepo);

    expect(detectMcpAgent(claudeRepo)).toBe("claude");
    writeRepoFile(claudeRepo, ".mcp.json", "{}\n");
    writeRepoFile(cursorRepo, ".cursor/settings.json", "{}\n");
    writeRepoFile(vscodeRepo, ".vscode/settings.json", "{}\n");

    expect(detectMcpAgent(claudeRepo)).toBe("claude");
    expect(detectMcpAgent(cursorRepo)).toBe("cursor");
    expect(detectMcpAgent(vscodeRepo)).toBe("vscode");
  });

  it("creates the detected agent's MCP config with the sidecar server", () => {
    const repoPath = createTempDir("sidecar-mcp-create-");
    temporaryDirs.push(repoPath);
    writeRepoFile(repoPath, ".cursor/settings.json", "{}\n");

    const result = runInit({ repoPath, mcp: true });

    expect(result.mcpAgent).toBe("cursor");
    expect(result.mcpConfigPath).toBe(MCP_CONFIG_TARGETS.cursor.relativePath);
    expect(result.mcpAction).toBe("created");
    expect(result.created).toContain(".cursor/mcp.json");
    const parsed = JSON.parse(
      readFileSync(join(repoPath, ".cursor/mcp.json"), "utf8"),
    ) as { mcpServers: { sidecar: { command: string; args: string[] } } };
    expect(parsed.mcpServers.sidecar.command).toBe("npx");
    expect(parsed.mcpServers.sidecar.args).toEqual([
      "-y",
      "@sandip-pathe/sidecar",
      "mcp",
    ]);
  });

  it("writes VS Code's servers key with stdio type", () => {
    const repoPath = createTempDir("sidecar-mcp-vscode-");
    temporaryDirs.push(repoPath);
    writeRepoFile(repoPath, ".vscode/settings.json", "{}\n");

    const result = runInit({ repoPath, mcp: true });

    expect(result.mcpAgent).toBe("vscode");
    expect(result.mcpAction).toBe("created");
    const parsed = JSON.parse(
      readFileSync(join(repoPath, ".vscode/mcp.json"), "utf8"),
    ) as { servers: { sidecar: { type: string } } };
    expect(parsed.servers.sidecar.type).toBe("stdio");
  });

  it("merges into an existing config without removing other servers", () => {
    const repoPath = createTempDir("sidecar-mcp-merge-");
    temporaryDirs.push(repoPath);
    writeRepoFile(
      repoPath,
      ".mcp.json",
      JSON.stringify({ mcpServers: { other: { command: "other" } } }),
    );

    const result = runInit({ repoPath, mcp: true });

    expect(result.mcpAgent).toBe("claude");
    expect(result.mcpAction).toBe("updated");
    const parsed = JSON.parse(
      readFileSync(join(repoPath, ".mcp.json"), "utf8"),
    ) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers.other).toEqual({ command: "other" });
    expect(parsed.mcpServers.sidecar).toBeDefined();
  });

  it("skips when sidecar is already configured or the file is unparseable", () => {
    const configuredRepo = createTempDir("sidecar-mcp-configured-");
    const brokenRepo = createTempDir("sidecar-mcp-broken-");
    temporaryDirs.push(configuredRepo, brokenRepo);
    writeRepoFile(
      configuredRepo,
      ".mcp.json",
      JSON.stringify({ mcpServers: { sidecar: { command: "custom" } } }),
    );
    writeRepoFile(brokenRepo, ".mcp.json", "{ not json");

    const configured = runInit({ repoPath: configuredRepo, mcp: true });
    const broken = runInit({ repoPath: brokenRepo, mcp: true });

    expect(configured.mcpAction).toBe("skipped");
    expect(configured.skipped).toContain(".mcp.json");
    expect(
      readFileSync(join(configuredRepo, ".mcp.json"), "utf8"),
    ).toContain("custom");
    expect(broken.mcpAction).toBe("skipped");
    expect(readFileSync(join(brokenRepo, ".mcp.json"), "utf8")).toBe(
      "{ not json",
    );
  });

  it("honors an explicit mcpAgent override over detection", () => {
    const repoPath = createTempDir("sidecar-mcp-override-");
    temporaryDirs.push(repoPath);
    writeRepoFile(repoPath, ".cursor/settings.json", "{}\n");

    const result = runInit({ repoPath, mcp: true, mcpAgent: "vscode" });

    expect(result.mcpAgent).toBe("vscode");
    expect(result.mcpConfigPath).toBe(".vscode/mcp.json");
    expect(existsSync(join(repoPath, ".cursor/mcp.json"))).toBe(false);
  });
});
