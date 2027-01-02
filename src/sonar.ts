import { createHash } from "node:crypto";
import { z } from "zod";
import { redactSecrets } from "./redact.js";
import type {
  IssueCategory,
  IssueItem,
  SonarCondition,
  SonarGateStatus,
  SonarQualityGate,
} from "./types.js";

export const DEFAULT_SONAR_HOST_URL = "https://sonarcloud.io";
export const DEFAULT_SONAR_ISSUE_TYPES = [
  "BUG",
  "VULNERABILITY",
  "CODE_SMELL",
] as const;

export interface SonarConfig {
  token?: string | undefined;
  projectKey?: string | undefined;
  organization?: string | undefined;
  hostUrl: string;
}

export interface SonarIssueRecord {
  key: string;
  rule: string;
  component: string;
  line?: number | undefined;
  message: string;
  type: string;
  severity: string;
  effort?: string | undefined;
  tags?: readonly string[] | undefined;
}

export interface SonarIssuesResult {
  configured: boolean;
  projectKey?: string | undefined;
  total: number;
  issues: SonarIssueRecord[];
  pagesFetched: number;
}

export type SonarFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface SonarClientOptions {
  config?: SonarConfig | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  fetchImpl?: SonarFetch | undefined;
  timeoutMs?: number | undefined;
  enabled?: boolean | undefined;
}

export interface SonarIssueQuery {
  types?: readonly string[] | undefined;
  pageSize?: number | undefined;
  maxPages?: number | undefined;
  branch?: string | undefined;
}

export class SonarApiError extends Error {
  public readonly status: number | undefined;

  public constructor(message: string, status?: number | undefined) {
    super(message);
    this.name = "SonarApiError";
    this.status = status;
  }
}

const SonarIssueSchema = z.object({
  key: z.string().min(1),
  rule: z.string().min(1),
  component: z.string().min(1),
  line: z.number().int().positive().optional(),
  message: z.string(),
  type: z.string().min(1),
  severity: z.string().min(1),
  effort: z.string().min(1).optional(),
  tags: z.array(z.string()).optional(),
});

const SonarIssuesResponseSchema = z.object({
  total: z.number().int().nonnegative().optional(),
  p: z.number().int().positive().optional(),
  ps: z.number().int().positive().optional(),
  issues: z.array(SonarIssueSchema).default([]),
});

const SonarConditionSchema = z.object({
  metricKey: z.string(),
  comparator: z.string(),
  errorThreshold: z.string(),
  actualValue: z.string(),
  status: z.string(),
});

const SonarQualityGateResponseSchema = z.object({
  projectStatus: z.object({
    status: z.string().min(1),
    conditions: z.array(SonarConditionSchema).default([]),
  }),
});

function normalizedOptional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

function resolveSonarConfig(
  env: NodeJS.ProcessEnv = process.env,
): SonarConfig {
  return {
    token: normalizedOptional(env.SONAR_TOKEN),
    projectKey: normalizedOptional(env.SONAR_PROJECT_KEY),
    organization: normalizedOptional(env.SONAR_ORG),
    hostUrl:
      normalizedOptional(env.SONAR_HOST_URL) ?? DEFAULT_SONAR_HOST_URL,
  };
}

function isSonarConfigured(config: SonarConfig): boolean {
  return (
    config.token !== undefined &&
    config.token.length > 0 &&
    config.projectKey !== undefined &&
    config.projectKey.length > 0
  );
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function stableSonarIssueId(issue: SonarIssueRecord): string {
  const hash = createHash("sha256")
    .update(`sonar:${issue.key}`)
    .digest("hex")
    .slice(0, 10);
  const rule = slugify(issue.rule);
  return `sonar-${rule.length > 0 ? rule : "issue"}-${hash}`;
}

function normalizeComponentPath(
  component: string,
  projectKey?: string | undefined,
): string {
  if (projectKey !== undefined && component.startsWith(`${projectKey}:`)) {
    const relative = component.slice(projectKey.length + 1);
    return relative.length > 0 ? relative : component;
  }

  const separator = component.indexOf(":");
  if (separator >= 0 && separator < component.length - 1) {
    return component.slice(separator + 1);
  }

  return component;
}

function categoryForSonarType(type: string): IssueCategory {
  const normalized = type.trim().toUpperCase();

  if (normalized === "VULNERABILITY" || normalized === "SECURITY_HOTSPOT") {
    return "security";
  }

  if (normalized === "BUG") {
    return "lint";
  }

  return "slop";
}

export function sonarIssueToIssueItem(
  issue: SonarIssueRecord,
  projectKey?: string | undefined,
): IssueItem {
  const filePath = normalizeComponentPath(issue.component, projectKey);
  const line = issue.line !== undefined && issue.line > 0 ? issue.line : 1;

  return {
    id: stableSonarIssueId(issue),
    filePath: filePath.length > 0 ? filePath : "sonar-project",
    line,
    category: categoryForSonarType(issue.type),
    ruleId: `sonar:${issue.rule}`,
    message: issue.message,
    status: "pending",
    fingerprint: `sonar:${issue.key}`,
    source: "sonar",
    sonarKey: issue.key,
    severity: issue.severity,
    ...(issue.effort === undefined ? {} : { effort: issue.effort }),
  };
}

export function parseQualityGateResponse(
  input: unknown,
  projectKey?: string | undefined,
  now: string = new Date().toISOString(),
): SonarQualityGate {
  const parsed = SonarQualityGateResponseSchema.parse(input);
  const normalizedStatus = parsed.projectStatus.status.trim().toUpperCase();
  const status: SonarGateStatus =
    normalizedStatus === "OK"
      ? "OK"
      : normalizedStatus === "NONE"
        ? "NONE"
        : "ERROR";
  const conditions: SonarCondition[] = parsed.projectStatus.conditions.map(
    (condition) => ({
      metricKey: condition.metricKey,
      comparator: condition.comparator,
      errorThreshold: condition.errorThreshold,
      actualValue: condition.actualValue,
      status: condition.status,
    }),
  );

  return {
    configured: true,
    status,
    passed: status === "OK" || status === "NONE",
    ...(projectKey === undefined ? {} : { projectKey }),
    conditions,
    fetchedAt: now,
  };
}

export function notConfiguredQualityGate(
  now: string = new Date().toISOString(),
  projectKey?: string | undefined,
): SonarQualityGate {
  return {
    configured: false,
    status: "NOT_CONFIGURED",
    passed: true,
    ...(projectKey === undefined ? {} : { projectKey }),
    conditions: [],
    fetchedAt: now,
  };
}

function clampInteger(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, Math.trunc(value)));
}

function buildApiUrl(
  hostUrl: string,
  pathname: string,
  params: ReadonlyArray<readonly [string, string]>,
): URL {
  const base = hostUrl.endsWith("/") ? hostUrl : `${hostUrl}/`;
  const url = new URL(pathname.replace(/^\//, ""), base);

  for (const [key, value] of params) {
    url.searchParams.set(key, value);
  }

  return url;
}

export class SonarQubeCloudClient {
  public readonly config: SonarConfig;
  private readonly fetchImpl: SonarFetch;
  private readonly timeoutMs: number;

  public constructor(options: SonarClientOptions = {}) {
    if (options.enabled === false) {
      this.config = {
        hostUrl: options.config?.hostUrl ?? DEFAULT_SONAR_HOST_URL,
      };
    } else {
      this.config = options.config ?? resolveSonarConfig(options.env);
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  public isConfigured(): boolean {
    return isSonarConfigured(this.config);
  }

  public async fetchIssues(
    options: SonarIssueQuery = {},
  ): Promise<SonarIssuesResult> {
    if (!this.isConfigured()) {
      return {
        configured: false,
        ...(this.config.projectKey === undefined
          ? {}
          : { projectKey: this.config.projectKey }),
        total: 0,
        issues: [],
        pagesFetched: 0,
      };
    }

    const projectKey = this.config.projectKey ?? "";
    const pageSize = clampInteger(options.pageSize ?? 100, 1, 500);
    const maxPages = clampInteger(options.maxPages ?? 5, 1, 50);
    const types = (options.types ?? DEFAULT_SONAR_ISSUE_TYPES).join(",");
    const collected: SonarIssueRecord[] = [];
    const seenKeys = new Set<string>();
    let total = 0;
    let pagesFetched = 0;

    for (let page = 1; page <= maxPages; page += 1) {
      const params: Array<readonly [string, string]> = [
        ["componentKeys", projectKey],
        ["resolved", "false"],
        ["types", types],
        ["ps", String(pageSize)],
        ["p", String(page)],
      ];

      if (this.config.organization !== undefined) {
        params.push(["organization", this.config.organization]);
      }

      if (options.branch !== undefined && options.branch.length > 0) {
        params.push(["branch", options.branch]);
      }

      const url = buildApiUrl(this.config.hostUrl, "/api/issues/search", params);
      const response = await this.fetchJson(url);
      const parsed = SonarIssuesResponseSchema.parse(response);
      pagesFetched += 1;
      total = parsed.total ?? collected.length + parsed.issues.length;

      for (const issue of parsed.issues) {
        if (!seenKeys.has(issue.key)) {
          seenKeys.add(issue.key);
          collected.push({
            key: issue.key,
            rule: issue.rule,
            component: issue.component,
            message: issue.message,
            type: issue.type,
            severity: issue.severity,
            ...(issue.line === undefined ? {} : { line: issue.line }),
            ...(issue.effort === undefined ? {} : { effort: issue.effort }),
            ...(issue.tags === undefined ? {} : { tags: issue.tags }),
          });
        }
      }

      if (
        parsed.issues.length === 0 ||
        collected.length >= total ||
        page * pageSize >= total
      ) {
        break;
      }
    }

    return {
      configured: true,
      projectKey,
      total,
      issues: collected,
      pagesFetched,
    };
  }

  public async fetchQualityGateStatus(
    options: { now?: string | undefined } = {},
  ): Promise<SonarQualityGate> {
    const now = options.now ?? new Date().toISOString();

    if (!this.isConfigured()) {
      return notConfiguredQualityGate(now, this.config.projectKey);
    }

    const projectKey = this.config.projectKey ?? "";
    const params: Array<readonly [string, string]> = [
      ["projectKey", projectKey],
    ];

    if (this.config.organization !== undefined) {
      params.push(["organization", this.config.organization]);
    }

    const url = buildApiUrl(
      this.config.hostUrl,
      "/api/qualitygates/project_status",
      params,
    );
    const response = await this.fetchJson(url);
    return parseQualityGateResponse(response, projectKey, now);
  }

  private async fetchJson(url: URL): Promise<unknown> {
    const token = this.config.token ?? "";
    let response: Response;

    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new SonarApiError(
        `SonarQube Cloud request failed: ${redactSecrets(message)}`,
      );
    }

    if (!response.ok) {
      const body = await response.text();
      const safeBody = redactSecrets(body).slice(0, 500);
      throw new SonarApiError(
        `SonarQube Cloud API returned HTTP ${response.status}${safeBody.length > 0 ? `: ${safeBody}` : ""}`,
        response.status,
      );
    }

    return (await response.json()) as unknown;
  }
}
