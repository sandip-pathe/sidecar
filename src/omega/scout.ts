import { isProtectedPath } from "../oracles/blastRadius.js";
import { isSafeRelativePath } from "../patch.js";
import { redactSecrets } from "../redact.js";
import {
  ensureUniqueIssueIds,
  scanRepositoryWithBaseline,
} from "../scanner.js";
import {
  SonarQubeCloudClient,
  sonarIssueToIssueItem,
} from "../sonar.js";
import type { SonarIssuesResult } from "../sonar.js";
import type {
  BaselineSnapshot,
  IssueCategory,
  IssueItem,
  SonarQualityGate,
} from "../types.js";

const CATEGORY_PRIORITY: Record<IssueCategory, number> = {
  security: 0,
  test: 1,
  typecheck: 2,
  lint: 3,
  slop: 4,
  "dead-code": 5,
};

export interface ScoutOptions {
  repoPath: string;
  shiftId?: string | undefined;
  sonarClient?: SonarQubeCloudClient | undefined;
  typecheckCommand?: string | undefined;
  lintCommand?: string | undefined;
  testCommand?: string | undefined;
  timeoutMs?: number | undefined;
  maxQueueSize?: number | undefined;
}

export interface ScoutResult {
  queue: IssueItem[];
  baseline: BaselineSnapshot;
  sonar: SonarQualityGate;
  localIssueCount: number;
  sonarIssueCount: number;
  initialOpenIssues?: number | undefined;
}

function issueDedupeKey(issue: IssueItem): string {
  return `${issue.filePath}|${issue.line}|${issue.ruleId}`;
}

function isSafeQueuePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");

  if (
    normalized.length === 0 ||
    normalized.startsWith("../") ||
    normalized.startsWith(".sidecar/") ||
    normalized.startsWith("runs/")
  ) {
    return false;
  }

  return isSafeRelativePath(normalized) && !isProtectedPath(normalized);
}

function sortChoreQueue(issues: readonly IssueItem[]): IssueItem[] {
  return [...issues].sort((left, right) => {
    const priority =
      CATEGORY_PRIORITY[left.category] - CATEGORY_PRIORITY[right.category];
    if (priority !== 0) {
      return priority;
    }

    const fileOrder = left.filePath.localeCompare(right.filePath);
    if (fileOrder !== 0) {
      return fileOrder;
    }

    if (left.line !== right.line) {
      return left.line - right.line;
    }

    return left.ruleId.localeCompare(right.ruleId);
  });
}

function dedupeIssues(issues: readonly IssueItem[]): IssueItem[] {
  const byKey = new Map<string, IssueItem>();
  const seenSonarKeys = new Set<string>();

  for (const issue of issues) {
    if (issue.sonarKey !== undefined) {
      if (seenSonarKeys.has(issue.sonarKey)) {
        continue;
      }
      seenSonarKeys.add(issue.sonarKey);
    }

    const key = issueDedupeKey(issue);
    const existing = byKey.get(key);

    if (existing === undefined) {
      byKey.set(key, issue);
      continue;
    }

    if (existing.source === "sonar" && issue.source !== "sonar") {
      byKey.set(key, issue);
    }
  }

  return Array.from(byKey.values());
}

function unavailableSonarGate(
  client: SonarQubeCloudClient,
  error: unknown,
  now: string,
): SonarQualityGate {
  const message = error instanceof Error ? error.message : String(error);
  return {
    configured: true,
    status: "UNAVAILABLE",
    passed: false,
    ...(client.config.projectKey === undefined
      ? {}
      : { projectKey: client.config.projectKey }),
    conditions: [],
    fetchedAt: now,
    error: redactSecrets(message),
  };
}

async function collectSonar(
  client: SonarQubeCloudClient,
): Promise<{
  issues: SonarIssuesResult;
  gate: SonarQualityGate;
}> {
  const now = new Date().toISOString();

  if (!client.isConfigured()) {
    return {
      issues: {
        configured: false,
        ...(client.config.projectKey === undefined
          ? {}
          : { projectKey: client.config.projectKey }),
        total: 0,
        issues: [],
        pagesFetched: 0,
      },
      gate: await client.fetchQualityGateStatus({ now }),
    };
  }

  const [issuesResult, gateResult] = await Promise.allSettled([
    client.fetchIssues(),
    client.fetchQualityGateStatus({ now }),
  ]);
  const issues: SonarIssuesResult =
    issuesResult.status === "fulfilled"
      ? issuesResult.value
      : {
          configured: false,
          ...(client.config.projectKey === undefined
            ? {}
            : { projectKey: client.config.projectKey }),
          total: 0,
          issues: [],
          pagesFetched: 0,
        };
  let gate: SonarQualityGate;

  if (gateResult.status === "fulfilled") {
    gate = gateResult.value;
  } else {
    gate = unavailableSonarGate(client, gateResult.reason, now);
  }

  if (issuesResult.status === "rejected" && gate.passed) {
    gate = unavailableSonarGate(client, issuesResult.reason, now);
  }

  return { issues, gate };
}

export async function runScout(options: ScoutOptions): Promise<ScoutResult> {
  const local = await scanRepositoryWithBaseline({
    repoPath: options.repoPath,
    typecheckCommand: options.typecheckCommand,
    lintCommand: options.lintCommand,
    testCommand: options.testCommand,
    timeoutMs: options.timeoutMs,
  });
  const sonarClient =
    options.sonarClient ?? new SonarQubeCloudClient({ enabled: false });
  const sonar = await collectSonar(sonarClient);
  const sonarIssues = sonar.issues.issues
    .map((issue) =>
      sonarIssueToIssueItem(issue, sonar.issues.projectKey),
    )
    .filter((issue) => isSafeQueuePath(issue.filePath));
  const localIssues = local.issues.map((issue) => ({
    ...issue,
    source: issue.source ?? ("local" as const),
  }));
  const combined = dedupeIssues([...localIssues, ...sonarIssues]).filter(
    (issue) => isSafeQueuePath(issue.filePath),
  );
  const unique = ensureUniqueIssueIds(combined, options.shiftId ?? "shift");
  const sorted = sortChoreQueue(unique);
  const maxQueueSize = options.maxQueueSize ?? 50;
  const queue = sorted.slice(0, maxQueueSize);
  const initialOpenIssues =
    sonar.issues.configured && sonar.issues.total >= 0
      ? sonar.issues.total
      : undefined;
  const gate: SonarQualityGate =
    initialOpenIssues === undefined
      ? sonar.gate
      : { ...sonar.gate, initialOpenIssues };

  return {
    queue,
    baseline: local.baseline,
    sonar: gate,
    localIssueCount: local.issues.length,
    sonarIssueCount: sonarIssues.length,
    ...(initialOpenIssues === undefined ? {} : { initialOpenIssues }),
  };
}
