import { describe, expect, it, vi } from "vitest";
import {
  SonarApiError,
  SonarQubeCloudClient,
  notConfiguredQualityGate,
  parseQualityGateResponse,
  sonarIssueToIssueItem,
} from "../src/sonar.js";
import type { SonarConfig } from "../src/sonar.js";

const configured: SonarConfig = {
  token: "test-token",
  projectKey: "sidecar-project",
  organization: "sidecar-org",
  hostUrl: "https://sonar.example.test",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("SonarQube Cloud client", () => {
  it("parses PASSED and FAILED Quality Gate responses", () => {
    const passed = parseQualityGateResponse(
      {
        projectStatus: {
          status: "OK",
          conditions: [
            {
              metricKey: "new_coverage",
              comparator: "LT",
              errorThreshold: "80",
              actualValue: "91.2",
              status: "OK",
            },
          ],
        },
      },
      "sidecar-project",
      "2026-12-22T00:00:00.000Z",
    );
    const failed = parseQualityGateResponse(
      {
        projectStatus: {
          status: "ERROR",
          conditions: [
            {
              metricKey: "bugs",
              comparator: "GT",
              errorThreshold: "0",
              actualValue: "3",
              status: "ERROR",
            },
          ],
        },
      },
      "sidecar-project",
    );

    expect(passed.passed).toBe(true);
    expect(passed.status).toBe("OK");
    expect(passed.conditions[0]?.metricKey).toBe("new_coverage");
    expect(failed.passed).toBe(false);
    expect(failed.status).toBe("ERROR");
  });

  it("treats a NONE Quality Gate (not analyzed/not gated) as not failing", () => {
    const gate = parseQualityGateResponse(
      {
        projectStatus: {
          status: "NONE",
          conditions: [],
        },
      },
      "sidecar-project",
      "2026-12-22T00:00:00.000Z",
    );

    expect(gate.configured).toBe(true);
    expect(gate.status).toBe("NONE");
    expect(gate.passed).toBe(true);
    expect(gate.conditions).toEqual([]);
  });

  it("maps Sonar issues into Sidecar issues with stable paths and categories", () => {
    const security = sonarIssueToIssueItem(
      {
        key: "AX123",
        rule: "typescript:S2068",
        component: "sidecar-project:src/auth.ts",
        line: 42,
        message: "Hard-coded credential",
        type: "VULNERABILITY",
        severity: "BLOCKER",
        effort: "10min",
      },
      "sidecar-project",
    );
    const bug = sonarIssueToIssueItem(
      {
        key: "AX124",
        rule: "typescript:S2583",
        component: "sidecar-project:src/flow.ts",
        message: "Condition always true",
        type: "BUG",
        severity: "MAJOR",
      },
      "sidecar-project",
    );

    expect(security.filePath).toBe("src/auth.ts");
    expect(security.category).toBe("security");
    expect(security.source).toBe("sonar");
    expect(security.sonarKey).toBe("AX123");
    expect(security.ruleId).toBe("sonar:typescript:S2068");
    expect(security.effort).toBe("10min");
    expect(bug.filePath).toBe("src/flow.ts");
    expect(bug.category).toBe("lint");
    expect(bug.line).toBe(1);
  });

  it("queries /api/issues/search and /api/qualitygates/project_status with auth", async () => {
    const fetchImpl = vi.fn(
      async (input: string | URL | Request, _init?: RequestInit) => {
      const url = new URL(String(input));

      if (url.pathname === "/api/issues/search") {
        return jsonResponse({
          total: 2,
          p: 1,
          ps: 100,
          issues: [
            {
              key: "issue-1",
              rule: "typescript:S100",
              component: "sidecar-project:src/a.ts",
              line: 3,
              message: "Rename function",
              type: "CODE_SMELL",
              severity: "MINOR",
            },
            {
              key: "issue-2",
              rule: "typescript:S2068",
              component: "sidecar-project:src/b.ts",
              line: 7,
              message: "Hard-coded credential",
              type: "VULNERABILITY",
              severity: "BLOCKER",
            },
          ],
        });
      }

      if (url.pathname === "/api/qualitygates/project_status") {
        return jsonResponse({
          projectStatus: {
            status: "OK",
            conditions: [],
          },
        });
      }

        return jsonResponse({ error: "not found" }, 404);
      },
    );
    const client = new SonarQubeCloudClient({
      config: configured,
      fetchImpl,
    });
    const issues = await client.fetchIssues();
    const gate = await client.fetchQualityGateStatus();
    const issueUrl = new URL(String(fetchImpl.mock.calls[0]?.[0]));
    const gateUrl = new URL(String(fetchImpl.mock.calls[1]?.[0]));
    const headers = fetchImpl.mock.calls[0]?.[1]?.headers as Record<
      string,
      string
    >;

    expect(issues.configured).toBe(true);
    expect(issues.total).toBe(2);
    expect(issues.issues).toHaveLength(2);
    expect(issueUrl.searchParams.get("componentKeys")).toBe("sidecar-project");
    expect(issueUrl.searchParams.get("organization")).toBe("sidecar-org");
    expect(issueUrl.searchParams.get("resolved")).toBe("false");
    expect(issueUrl.searchParams.get("types")).toBe(
      "BUG,VULNERABILITY,CODE_SMELL",
    );
    expect(headers.Authorization).toBe("Bearer test-token");
    expect(gateUrl.pathname).toBe("/api/qualitygates/project_status");
    expect(gateUrl.searchParams.get("projectKey")).toBe("sidecar-project");
    expect(gate.passed).toBe(true);
  });

  it("degrades to local-only mode when SONAR_TOKEN is absent", async () => {
    const fetchImpl = vi.fn();
    const client = new SonarQubeCloudClient({
      env: {},
      fetchImpl,
    });
    const issues = await client.fetchIssues();
    const gate = await client.fetchQualityGateStatus();

    expect(client.isConfigured()).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(issues).toMatchObject({
      configured: false,
      total: 0,
      issues: [],
    });
    expect(gate).toMatchObject({
      configured: false,
      status: "NOT_CONFIGURED",
      passed: true,
    });
    expect(notConfiguredQualityGate("2026-12-22T00:00:00.000Z")).toMatchObject({
      configured: false,
      status: "NOT_CONFIGURED",
      passed: true,
    });
  });

  it("ignores Sonar env credentials when explicitly disabled", async () => {
    const fetchImpl = vi.fn();
    const client = new SonarQubeCloudClient({
      enabled: false,
      env: {
        SONAR_TOKEN: "sonar-secret",
        SONAR_PROJECT_KEY: "sidecar-project",
        SONAR_ORG: "sidecar-org",
        SONAR_HOST_URL: "https://sonar.example.test",
      },
      fetchImpl,
    });

    expect(client.isConfigured()).toBe(false);
    expect(client.config).toEqual({ hostUrl: "https://sonarcloud.io" });
    expect(await client.fetchIssues()).toMatchObject({
      configured: false,
      total: 0,
      issues: [],
    });
    expect(await client.fetchQualityGateStatus()).toMatchObject({
      configured: false,
      status: "NOT_CONFIGURED",
      passed: true,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("surfaces HTTP errors without leaking tokens", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response("denied for fw_secret_token_123", { status: 401 }),
    );
    const client = new SonarQubeCloudClient({
      config: configured,
      fetchImpl,
    });

    await expect(client.fetchIssues()).rejects.toBeInstanceOf(SonarApiError);

    try {
      await client.fetchIssues();
    } catch (error) {
      expect(error).toBeInstanceOf(SonarApiError);
      expect((error as Error).message).toContain("HTTP 401");
      expect((error as Error).message).not.toContain("fw_secret_token_123");
    }
  });
});
