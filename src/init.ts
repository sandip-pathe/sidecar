import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { GovernancePolicyFileName } from "./policy.js";
import { GOVERNANCE_POLICY_FILES } from "./policy.js";
import {
  SHIFT_CONFIG_RELATIVE_PATH,
  defaultShiftConfig,
  readShiftConfig,
  renderShiftConfig,
  type ShiftConfig,
} from "./shiftConfig.js";

export const SIDECAR_AGENTS_MARKER = "<!-- sidecar:verify -->";
export const SIDECAR_HOOK_MARKER = "# sidecar:verify-hook";
export const SIDECAR_GITIGNORE_ENTRIES = [
  "runs/",
  ".sidecar/state/",
  ".sidecar/memory/",
  ".sidecar/logs/",
] as const;

const DEFAULT_POLICY_CONTENT: Record<GovernancePolicyFileName, string> = {
  "apply.md": [
    "# Apply Policy",
    "",
    "Apply Sidecar fixes only within safe blast-radius limits.",
    "",
    "max-files: 2",
    "max-lines: 60",
    "protected-paths: .github/**, package.json, package-lock.json",
    "",
  ].join("\n"),
  "approve.md": [
    "# Approve Policy",
    "",
    "require-human-approval: true",
    "auto-approve: false",
    "",
  ].join("\n"),
  "merge.md": [
    "# Merge Policy",
    "",
    "auto-merge: disabled",
    "merge: deny",
    "",
  ].join("\n"),
  "risk.md": [
    "# Risk Policy",
    "",
    "block-high-risk: true",
    "require-tests: true",
    "require-typecheck: true",
    "",
  ].join("\n"),
};

export const DEFAULT_WORKFLOW_CONTENT = [
  "name: Sidecar PR verification",
  "",
  "on:",
  "  pull_request:",
  "",
  "permissions:",
  "  contents: read",
  "  pull-requests: write",
  "  issues: write",
  "",
  "jobs:",
  "  sidecar:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - uses: actions/checkout@v4",
  "        with:",
  "          fetch-depth: 0",
  "      - uses: sandip-pathe/sidecar-night-shift-hackathon@main",
  "        env:",
  "          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}",
  "          OPENAI_BASE_URL: ${{ vars.OPENAI_BASE_URL }}",
  "          FIREWORKS_API_KEY: ${{ secrets.FIREWORKS_API_KEY }}",
  "          FIREWORKS_MODEL: ${{ vars.FIREWORKS_MODEL }}",
  "        with:",
  "          command: review",
  "          pr: ${{ github.event.pull_request.number }}",
  "          repository: ${{ github.repository }}",
  "",
].join("\n");

export const DEFAULT_AGENTS_SECTION = [
  SIDECAR_AGENTS_MARKER,
  "## Verify with Sidecar",
  "",
  "Before proposing or pushing a commit, run `npx -y @sandip-pathe/sidecar verify --repo . --json` and fix every failing deterministic oracle. Sidecar checks blast radius, lint, typecheck, real tests, and AST slop (including `@ts-ignore`, `as any`, empty `catch {}`, skipped tests, Python suppressions, and `AGENTS.md` tampering). Do not silence or skip checks to make them pass.",
  "",
].join("\n");

export const DEFAULT_PRE_PUSH_HOOK = [
  "#!/bin/sh",
  SIDECAR_HOOK_MARKER,
  "# Installed by `sidecar init --hook`. Remove this file to stop verifying before push.",
  "npx -y @sandip-pathe/sidecar verify --repo . --json",
  "",
].join("\n");

export type McpAgent = "claude" | "cursor" | "vscode";

export interface McpConfigTarget {
  agent: McpAgent;
  relativePath: string;
  label: string;
}

export const MCP_CONFIG_TARGETS: Record<McpAgent, McpConfigTarget> = {
  claude: {
    agent: "claude",
    relativePath: ".mcp.json",
    label: "Claude Code",
  },
  cursor: {
    agent: "cursor",
    relativePath: ".cursor/mcp.json",
    label: "Cursor",
  },
  vscode: {
    agent: "vscode",
    relativePath: ".vscode/mcp.json",
    label: "VS Code / Codex",
  },
};

export const MCP_TOOL_NAMES = [
  "sidecar_verify_diff",
  "sidecar_scan_slop",
  "sidecar_get_policy",
] as const;

export function detectMcpAgent(repoPath: string): McpAgent {
  if (existsSync(join(repoPath, ".mcp.json"))) {
    return "claude";
  }

  if (existsSync(join(repoPath, ".cursor"))) {
    return "cursor";
  }

  if (existsSync(join(repoPath, ".vscode"))) {
    return "vscode";
  }

  return "claude";
}

export interface InitOptions {
  repoPath: string;
  shiftConfig?: ShiftConfig | undefined;
  persistShiftConfig?: boolean | undefined;
  hook?: boolean | undefined;
  mcp?: boolean | undefined;
  mcpAgent?: McpAgent | undefined;
}

export interface InitResult {
  repoPath: string;
  created: string[];
  skipped: string[];
  agentsUpdated: boolean;
  agentsCreated: boolean;
  configFiles: string[];
  workflowPath: string;
  agentsPath: string;
  shiftConfigPath: string;
  shiftConfig: ShiftConfig;
  shiftConfigWritten: boolean;
  gitignoreUpdated: boolean;
  hookPath: string | null;
  hookInstalled: boolean;
  mcpAgent: McpAgent | null;
  mcpConfigPath: string | null;
  mcpAction: "created" | "updated" | "skipped" | "not-requested";
}

// Sidecar writes logs, checkpoints, and reports into runs/ and .sidecar/ while
// a shift is running. Without ignore entries the fixer sees its own state as a
// dirty working tree and refuses to start. Existing lines are never removed.
function ensureRuntimeGitignore(repoPath: string): {
  created: boolean;
  updated: boolean;
} {
  const gitignorePath = join(repoPath, ".gitignore");
  const existing = existsSync(gitignorePath)
    ? readFileSync(gitignorePath, "utf8")
    : null;
  const present = new Set(
    (existing ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim()),
  );
  const missing = SIDECAR_GITIGNORE_ENTRIES.filter(
    (entry) => !present.has(entry),
  );

  if (missing.length === 0) {
    return { created: false, updated: false };
  }

  const block = [
    "# Sidecar runtime state (logs, checkpoints, reports)",
    ...missing,
    "",
  ].join("\n");

  if (existing === null) {
    writeFileSync(gitignorePath, block, "utf8");
    return { created: true, updated: true };
  }

  const separator = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
  writeFileSync(gitignorePath, `${existing}${separator}${block}`, "utf8");
  return { created: false, updated: true };
}

function writeIfMissing(
  repoPath: string,
  relativePath: string,
  content: string,
  created: string[],
  skipped: string[],
): void {
  const absolutePath = join(repoPath, relativePath);

  if (existsSync(absolutePath)) {
    skipped.push(relativePath);
    return;
  }

  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, content, "utf8");
  created.push(relativePath);
}

function installPrePushHook(
  repoPath: string,
  created: string[],
  skipped: string[],
): { hookPath: string | null; hookInstalled: boolean } {
  const gitDirectory = join(repoPath, ".git");

  if (!existsSync(gitDirectory) || !statSync(gitDirectory).isDirectory()) {
    return { hookPath: null, hookInstalled: false };
  }

  const relativePath = ".git/hooks/pre-push";
  writeIfMissing(
    repoPath,
    relativePath,
    DEFAULT_PRE_PUSH_HOOK,
    created,
    skipped,
  );

  const absolutePath = join(repoPath, relativePath);
  // "Installed" means our hook is in place: either we just wrote it, or a
  // previous run did (the marker is present). A user's own pre-push hook is
  // kept untouched and reported as not installed so the CLI can say so.
  const hookInstalled =
    existsSync(absolutePath) &&
    readFileSync(absolutePath, "utf8").includes(SIDECAR_HOOK_MARKER);

  if (hookInstalled) {
    // Windows ignores the executable bit; POSIX shells need it.
    try {
      chmodSync(absolutePath, 0o755);
    } catch (error) {
      const code =
        error !== null && typeof error === "object" && "code" in error
          ? error.code
          : undefined;
      if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EACCES") {
        throw error;
      }
      // Non-fatal: some filesystems reject chmod.
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `warning: could not mark ${relativePath} executable: ${message}`,
      );
    }
  }

  return { hookPath: relativePath, hookInstalled };
}

function mcpServerEntry(): Record<string, unknown> {
  return {
    command: "npx",
    args: ["-y", "@sandip-pathe/sidecar", "mcp"],
  };
}

function writeMcpConfig(
  repoPath: string,
  agent: McpAgent,
  created: string[],
  skipped: string[],
): "created" | "updated" | "skipped" {
  const target = MCP_CONFIG_TARGETS[agent];
  const absolutePath = join(repoPath, target.relativePath);

  const entryKey = agent === "vscode" ? "servers" : "mcpServers";
  const sidecarEntry = mcpServerEntry();

  let existing: Record<string, unknown> | null = null;
  let unparseable = false;
  if (existsSync(absolutePath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(absolutePath, "utf8"));
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed)
      ) {
        existing = parsed as Record<string, unknown>;
      } else {
        unparseable = true;
      }
    } catch {
      unparseable = true;
    }
  }

  // Never overwrite a file we cannot safely merge.
  if (unparseable) {
    skipped.push(target.relativePath);
    return "skipped";
  }

  if (existing !== null) {
    const servers = existing[entryKey];

    if (
      servers !== null &&
      typeof servers === "object" &&
      !Array.isArray(servers) &&
      (servers as Record<string, unknown>).sidecar !== undefined
    ) {
      skipped.push(target.relativePath);
      return "skipped";
    }

    const merged: Record<string, unknown> = {
      ...existing,
      [entryKey]: {
        ...(servers !== null && typeof servers === "object"
          ? (servers as Record<string, unknown>)
          : {}),
        sidecar:
          agent === "vscode"
            ? { type: "stdio", ...sidecarEntry }
            : sidecarEntry,
      },
    };
    writeFileSync(absolutePath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
    return "updated";
  }

  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(
    absolutePath,
    `${JSON.stringify(
      {
        [entryKey]: {
          sidecar:
            agent === "vscode"
              ? { type: "stdio", ...sidecarEntry }
              : sidecarEntry,
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  created.push(target.relativePath);
  return "created";
}

export function runInit(options: InitOptions): InitResult {
  const repoPath = resolve(options.repoPath);
  const created: string[] = [];
  const skipped: string[] = [];
  const configFiles: string[] = [];

  for (const fileName of GOVERNANCE_POLICY_FILES) {
    const relativePath = `.sidecar/config/${fileName}`;
    configFiles.push(relativePath);
    writeIfMissing(
      repoPath,
      relativePath,
      DEFAULT_POLICY_CONTENT[fileName],
      created,
      skipped,
    );
  }

  // The user's onboarding answers live in shift.md. Without an explicit
  // config (flags or interactive answers) an existing file is never touched,
  // so re-running init stays idempotent and never clobbers their numbers.
  const existingShiftConfig = readShiftConfig(repoPath);
  const shiftConfig = options.shiftConfig ?? existingShiftConfig ?? defaultShiftConfig();
  const shiftConfigPath = join(repoPath, SHIFT_CONFIG_RELATIVE_PATH);
  let shiftConfigWritten = false;

  if (options.shiftConfig !== undefined && options.persistShiftConfig !== false) {
    mkdirSync(dirname(shiftConfigPath), { recursive: true });
    writeFileSync(
      shiftConfigPath,
      renderShiftConfig(options.shiftConfig),
      "utf8",
    );
    shiftConfigWritten = true;
    if (existingShiftConfig === null) {
      created.push(SHIFT_CONFIG_RELATIVE_PATH);
    }
  } else if (!existsSync(shiftConfigPath)) {
    mkdirSync(dirname(shiftConfigPath), { recursive: true });
    writeFileSync(shiftConfigPath, renderShiftConfig(shiftConfig), "utf8");
    shiftConfigWritten = true;
    created.push(SHIFT_CONFIG_RELATIVE_PATH);
  } else {
    skipped.push(SHIFT_CONFIG_RELATIVE_PATH);
  }

  const gitignore = ensureRuntimeGitignore(repoPath);
  if (gitignore.created) {
    created.push(".gitignore");
  }

  let hookPath: string | null = null;
  let hookInstalled = false;

  if (options.hook === true) {
    const hook = installPrePushHook(repoPath, created, skipped);
    hookPath = hook.hookPath;
    hookInstalled = hook.hookInstalled;
  }

  let mcpAgent: McpAgent | null = null;
  let mcpConfigPath: string | null = null;
  let mcpAction: InitResult["mcpAction"] = "not-requested";

  if (options.mcp === true) {
    mcpAgent = options.mcpAgent ?? detectMcpAgent(repoPath);
    mcpAction = writeMcpConfig(repoPath, mcpAgent, created, skipped);
    mcpConfigPath = MCP_CONFIG_TARGETS[mcpAgent].relativePath;
  }

  const workflowPath = ".github/workflows/sidecar-pr.yml";
  writeIfMissing(
    repoPath,
    workflowPath,
    DEFAULT_WORKFLOW_CONTENT,
    created,
    skipped,
  );

  const agentsPath = "AGENTS.md";
  const absoluteAgentsPath = join(repoPath, agentsPath);
  let agentsUpdated = false;
  let agentsCreated = false;

  if (!existsSync(absoluteAgentsPath)) {
    writeFileSync(absoluteAgentsPath, DEFAULT_AGENTS_SECTION, "utf8");
    created.push(agentsPath);
    agentsCreated = true;
    agentsUpdated = true;
  } else {
    const existing = readFileSync(absoluteAgentsPath, "utf8");
    const alreadyConfigured =
      existing.includes(SIDECAR_AGENTS_MARKER) ||
      existing.includes("## Verify with Sidecar");

    if (alreadyConfigured) {
      skipped.push(agentsPath);
    } else {
      const separator =
        existing.trimEnd().length === 0 ? "" : "\n\n";
      writeFileSync(
        absoluteAgentsPath,
        `${existing.trimEnd()}${separator}${DEFAULT_AGENTS_SECTION}`,
        "utf8",
      );
      agentsUpdated = true;
    }
  }

  return {
    repoPath,
    created,
    skipped,
    agentsUpdated,
    agentsCreated,
    configFiles,
    workflowPath,
    agentsPath,
    shiftConfigPath: SHIFT_CONFIG_RELATIVE_PATH,
    shiftConfig,
    shiftConfigWritten,
    gitignoreUpdated: gitignore.updated,
    hookPath,
    hookInstalled,
    mcpAgent,
    mcpConfigPath,
    mcpAction,
  };
}
