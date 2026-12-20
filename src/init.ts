import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { GovernancePolicyFileName } from "./policy.js";
import { GOVERNANCE_POLICY_FILES } from "./policy.js";

export const SIDECAR_AGENTS_MARKER = "<!-- sidecar:verify -->";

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
  "      - uses: sandip-pathe/sidecar@main",
  "        env:",
  "          FIREWORKS_API_KEY: ${{ secrets.FIREWORKS_API_KEY }}",
  "          NEXUS_API_KEY: ${{ secrets.NEXUS_API_KEY }}",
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

export interface InitOptions {
  repoPath: string;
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
  };
}
