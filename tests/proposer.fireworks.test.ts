import { afterEach, describe, expect, it, vi } from "vitest";
import OpenAI from "openai";
import {
  FireworksProposer,
  ProposalValidationError,
} from "../src/proposer/fireworks.js";
import type { ProposerResult } from "../src/proposer/fireworks.js";
import { ModelRouter } from "../src/proposer/router.js";
import type { IssueItem, MemoryLesson } from "../src/types.js";

afterEach(() => vi.unstubAllEnvs());

const issue: IssueItem = {
  id: "issue-1",
  filePath: "src/example.ts",
  line: 3,
  category: "slop",
  ruleId: "todo_fixme_stub",
  message: "TODO: remove secret fw_private_key_123",
  status: "pending",
  fingerprint: "fingerprint",
};

const memoryLesson: MemoryLesson = {
  id: "lesson-1",
  scope: "src/example.ts",
  lesson: "Remove TODO markers without adding any.",
  hits: 0,
};

function responseFor(content: string): Response {
  return new Response(
    JSON.stringify({
      model: "fake-model",
      usage: {
        prompt_tokens: 11,
        completion_tokens: 22,
      },
      choices: [
        {
          message: {
            role: "assistant",
            content,
          },
        },
      ],
    }),
    {
      status: 200,
      headers: {
        "content-type": "application/json",
      },
    },
  );
}

function createFetchSpy(responses: readonly string[]) {
  const calls: Array<{ body: string }> = [];
  let index = 0;

  const fetch = vi.fn(async (_input: Request | string | URL, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ body });

    const content = responses[index] ?? "";
    index += 1;

    return responseFor(content);
  });

  return { fetch, calls };
}

describe("FireworksProposer", () => {
  it("redacts secrets from prompts and validates strict structured output", async () => {
    const { fetch, calls } = createFetchSpy([
      JSON.stringify({
        summary: "Remove TODO",
        edits: [
          {
            path: "src/example.ts",
            content: "export const fixed = true;\n",
          },
        ],
        rationale: "The TODO is gone.",
      }),
    ]);
    const client = new OpenAI({
      apiKey: "test-key",
      baseURL: "https://example.test/v1",
      fetch,
    });
    const proposer = new FireworksProposer({
      apiKey: "test-key",
      baseURL: "https://example.test/v1",
      model: "test-model",
      client,
    });
    const result = await proposer.propose({
      issue,
      repoPath: "D:/repo",
      attempt: 1,
      memoryLessons: [memoryLesson],
    });

    expect(result.modelId).toBe("fake-model");
    expect(result.usage.promptTokens).toBe(11);
    expect(result.usage.completionTokens).toBe(22);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.proposal.edits).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toContain("[REDACTED]");
    expect(calls[0]?.body).not.toContain("fw_private_key_123");
  });

  it("retries malformed JSON once and fails clearly if the retry is invalid", async () => {
    const { fetch, calls } = createFetchSpy(["not json", "{oops"]);
    const client = new OpenAI({
      apiKey: "test-key",
      baseURL: "https://example.test/v1",
      fetch,
    });
    const proposer = new FireworksProposer({
      apiKey: "test-key",
      baseURL: "https://example.test/v1",
      model: "test-model",
      client,
    });

    await expect(
      proposer.propose({
        issue,
        repoPath: "D:/repo",
        attempt: 1,
        memoryLessons: [],
      }),
    ).rejects.toThrow(ProposalValidationError);
    expect(calls).toHaveLength(2);
  });

  it("counts exact tokens and cost across validation retries", async () => {
    const previousInputRate = process.env.SIDECAR_STRONG_INPUT_USD_PER_MILLION;
    const previousOutputRate = process.env.SIDECAR_STRONG_OUTPUT_USD_PER_MILLION;
    process.env.SIDECAR_STRONG_INPUT_USD_PER_MILLION = "0.30";
    process.env.SIDECAR_STRONG_OUTPUT_USD_PER_MILLION = "1.20";

    const { fetch, calls } = createFetchSpy([
      "not json",
      JSON.stringify({
        summary: "Remove TODO",
        edits: [
          {
            path: "src/example.ts",
            content: "export const fixed = true;\n",
          },
        ],
        rationale: "The TODO is gone.",
      }),
    ]);
    const client = new OpenAI({
      apiKey: "test-key",
      baseURL: "https://example.test/v1",
      fetch,
    });
    const proposer = new FireworksProposer({
      apiKey: "test-key",
      baseURL: "https://example.test/v1",
      model: "test-model",
      client,
    });

    let result: ProposerResult | undefined;

    try {
      result = await proposer.propose({
        issue,
        repoPath: "D:/repo",
        attempt: 1,
        memoryLessons: [],
      });
    } finally {
      if (previousInputRate === undefined) {
        delete process.env.SIDECAR_STRONG_INPUT_USD_PER_MILLION;
      } else {
        process.env.SIDECAR_STRONG_INPUT_USD_PER_MILLION = previousInputRate;
      }

      if (previousOutputRate === undefined) {
        delete process.env.SIDECAR_STRONG_OUTPUT_USD_PER_MILLION;
      } else {
        process.env.SIDECAR_STRONG_OUTPUT_USD_PER_MILLION = previousOutputRate;
      }
    }

    expect(calls).toHaveLength(2);
    expect(result?.usage.promptTokens).toBe(22);
    expect(result?.usage.completionTokens).toBe(44);
    expect(result?.usage.costUsd).toBeGreaterThan(0);
  });

  it("uses OpenAI credentials and base URL before optional Fireworks", () => {
    vi.stubEnv("OPENAI_API_KEY", "openai-test-key");
    vi.stubEnv("OPENAI_BASE_URL", "https://openai.example/v1");
    vi.stubEnv("FIREWORKS_API_KEY", "fireworks-test-key");
    vi.stubEnv("FIREWORKS_MODEL", "fireworks-test-model");

    const router = new ModelRouter();
    const client = (router as unknown as {
      client: { apiKey: string; baseURL: string };
    }).client;

    expect(client.apiKey).toBe("openai-test-key");
    expect(client.baseURL).toBe("https://openai.example/v1");
    expect(router.route("patch_generation").modelId).toBe("gpt-6-luna");
  });

  it("fails clearly when no model credentials are configured", () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("FIREWORKS_API_KEY", "");
    expect(() => new FireworksProposer()).toThrow(/OPENAI_API_KEY/);
  });

  it("does not mislabel real API errors as invalid JSON", async () => {
    const fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          error: { message: "invalid api key", type: "invalid_request_error" },
        }),
        {
          status: 400,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    const client = new OpenAI({
      apiKey: "test-key",
      baseURL: "https://example.test/v1",
      fetch,
    });
    const proposer = new FireworksProposer({
      apiKey: "test-key",
      baseURL: "https://example.test/v1",
      model: "test-model",
      client,
    });

    let caught: unknown;
    try {
      await proposer.propose({
        issue,
        repoPath: "D:/repo",
        attempt: 1,
        memoryLessons: [],
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(OpenAI.APIError);
    expect(caught).not.toBeInstanceOf(ProposalValidationError);
  });
});
