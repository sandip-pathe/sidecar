import OpenAI from "openai";
import { z } from "zod";
import { afterEach, describe, expect, it } from "vitest";
import {
  ModelConfigError,
  ModelResponseValidationError,
  ModelRouter,
  ModelUsageMissingError,
  estimateModelCostUsd,
  resolveModelForTask,
  validateModelId,
} from "../src/proposer/router.js";

const schema = z.object({
  value: z.string().min(1),
});

function createFetch(response: unknown): {
  fetch: () => Promise<Response>;
} {
  const fetch = async () =>
    new Response(JSON.stringify(response), {
      status: 200,
      headers: {
        "content-type": "application/json",
      },
    });

  return { fetch };
}

function completionResponse(
  model: string,
  content: unknown,
  usage?: { prompt_tokens: number; completion_tokens: number },
) {
  return {
    model,
    usage,
    choices: [
      {
        message: {
          role: "assistant",
          content: JSON.stringify(content),
        },
      },
    ],
  };
}

describe("two-tier model router", () => {
  const envKeys = [
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "FIREWORKS_API_KEY",
    "FIREWORKS_BASE_URL",
    "FIREWORKS_MODEL",
    "FIREWORKS_INPUT_USD_PER_MILLION",
    "FIREWORKS_OUTPUT_USD_PER_MILLION",
    "SIDECAR_FAST_MODEL",
    "SIDECAR_STRONG_MODEL",
    "SIDECAR_FAST_INPUT_USD_PER_MILLION",
    "SIDECAR_FAST_OUTPUT_USD_PER_MILLION",
  ] as const;
  const previousEnv = Object.fromEntries(
    envKeys.map((key) => [key, process.env[key]]),
  ) as Record<(typeof envKeys)[number], string | undefined>;

  afterEach(() => {
    for (const key of envKeys) {
      const value = previousEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it("routes cheap tasks to the fast model and complex tasks to the strong model", () => {
    process.env.SIDECAR_FAST_MODEL = "fast-model";
    process.env.SIDECAR_STRONG_MODEL = "strong-model";
    process.env.FIREWORKS_MODEL = "fallback-model";

    expect(resolveModelForTask("pr_summary")).toMatchObject({
      tier: "fast",
      modelId: "fast-model",
    });
    expect(resolveModelForTask("risk_triage")).toMatchObject({
      tier: "fast",
      modelId: "fast-model",
    });
    expect(resolveModelForTask("flake_classification")).toMatchObject({
      tier: "fast",
      modelId: "fast-model",
    });
    expect(resolveModelForTask("rule_matching")).toMatchObject({
      tier: "fast",
      modelId: "fast-model",
    });
    expect(resolveModelForTask("code_review")).toMatchObject({
      tier: "strong",
      modelId: "strong-model",
    });
    expect(resolveModelForTask("patch_generation")).toMatchObject({
      tier: "strong",
      modelId: "strong-model",
    });
  });

  it("falls back to FIREWORKS_MODEL when a tier-specific model is not configured", () => {
    delete process.env.SIDECAR_FAST_MODEL;
    delete process.env.SIDECAR_STRONG_MODEL;
    delete process.env.OPENAI_API_KEY;
    process.env.FIREWORKS_API_KEY = "fw-test-key";
    process.env.FIREWORKS_MODEL = "fallback-model";

    expect(resolveModelForTask("pr_summary").modelId).toBe("fallback-model");
    expect(resolveModelForTask("patch_generation").modelId).toBe(
      "fallback-model",
    );
  });

  it("estimates USD cost from tier-specific and fallback per-million rates", () => {
    delete process.env.OPENAI_API_KEY;
    process.env.FIREWORKS_API_KEY = "fw-test-key";
    delete process.env.SIDECAR_FAST_INPUT_USD_PER_MILLION;
    delete process.env.SIDECAR_FAST_OUTPUT_USD_PER_MILLION;
    delete process.env.FIREWORKS_INPUT_USD_PER_MILLION;
    delete process.env.FIREWORKS_OUTPUT_USD_PER_MILLION;

    expect(estimateModelCostUsd(1_000_000, 1_000_000, "fast")).toBe(0);

    process.env.FIREWORKS_INPUT_USD_PER_MILLION = "0.5";
    process.env.FIREWORKS_OUTPUT_USD_PER_MILLION = "1.5";
    expect(estimateModelCostUsd(2_000_000, 1_000_000, "strong")).toBeCloseTo(
      2.5,
      12,
    );

    process.env.SIDECAR_FAST_INPUT_USD_PER_MILLION = "0.1";
    process.env.SIDECAR_FAST_OUTPUT_USD_PER_MILLION = "0.2";
    expect(estimateModelCostUsd(1_000_000, 1_000_000, "fast")).toBeCloseTo(
      0.3,
      12,
    );

    delete process.env.SIDECAR_FAST_INPUT_USD_PER_MILLION;
    delete process.env.SIDECAR_FAST_OUTPUT_USD_PER_MILLION;
    delete process.env.FIREWORKS_INPUT_USD_PER_MILLION;
    delete process.env.FIREWORKS_OUTPUT_USD_PER_MILLION;
  });

  it("validates model ids and rejects placeholder or unknown models", () => {
    delete process.env.SIDECAR_KNOWN_MODELS;

    expect(validateModelId("  accounts/fireworks/models/ok  ", "fast tasks")).toBe(
      "accounts/fireworks/models/ok",
    );
    expect(() => validateModelId("   ", "fast tasks")).toThrow(ModelConfigError);
    expect(() => validateModelId("unknown", "fast tasks")).toThrow(
      ModelConfigError,
    );
    expect(() => validateModelId("bad model", "fast tasks")).toThrow(
      ModelConfigError,
    );

    process.env.SIDECAR_KNOWN_MODELS = "allowed-model";
    expect(validateModelId("allowed-model", "fast tasks")).toBe(
      "allowed-model",
    );
    expect(() => validateModelId("other-model", "fast tasks")).toThrow(
      /Unknown model ID/,
    );

    delete process.env.SIDECAR_KNOWN_MODELS;
  });

  it("records exact token usage and estimated USD cost", async () => {
    process.env.SIDECAR_FAST_MODEL = "fast-model";
    process.env.SIDECAR_FAST_INPUT_USD_PER_MILLION = "0.1";
    process.env.SIDECAR_FAST_OUTPUT_USD_PER_MILLION = "0.2";

    const { fetch } = createFetch(
      completionResponse(
        "fast-model",
        { value: "ok" },
        { prompt_tokens: 10, completion_tokens: 20 },
      ),
    );
    const client = new OpenAI({
      apiKey: "test-key",
      baseURL: "https://example.test/v1",
      fetch,
    });
    const router = new ModelRouter({ client });
    const completion = await router.completeJson(
      "pr_summary",
      [{ role: "user", content: "Summarize this PR" }],
      schema,
    );
    const usage = router.usageSnapshot();

    expect(completion.data.value).toBe("ok");
    expect(completion.modelId).toBe("fast-model");
    expect(completion.promptTokens).toBe(10);
    expect(completion.completionTokens).toBe(20);
    expect(completion.costUsd).toBeCloseTo(0.000005, 12);
    expect(usage.promptTokens).toBe(10);
    expect(usage.completionTokens).toBe(20);
    expect(usage.costUsd).toBeCloseTo(0.000005, 12);
    expect(usage.records[0]?.task).toBe("pr_summary");
    expect(usage.records[0]?.tier).toBe("fast");
  });

  it("rejects model responses without exact usage", async () => {
    process.env.SIDECAR_FAST_MODEL = "fast-model";
    const { fetch } = createFetch(
      completionResponse("fast-model", { value: "ok" }),
    );
    const client = new OpenAI({
      apiKey: "test-key",
      baseURL: "https://example.test/v1",
      fetch,
    });
    const router = new ModelRouter({ client });

    await expect(
      router.completeJson(
        "pr_summary",
        [{ role: "user", content: "Summarize this PR" }],
        schema,
      ),
    ).rejects.toThrow(ModelUsageMissingError);
  });

  it("validates structured model output", async () => {
    process.env.SIDECAR_STRONG_MODEL = "strong-model";
    const { fetch } = createFetch(
      completionResponse(
        "strong-model",
        { wrong: "shape" },
        { prompt_tokens: 1, completion_tokens: 1 },
      ),
    );
    const client = new OpenAI({
      apiKey: "test-key",
      baseURL: "https://example.test/v1",
      fetch,
    });
    const router = new ModelRouter({ client });

    await expect(
      router.completeJson(
        "code_review",
        [{ role: "user", content: "Review this code" }],
        schema,
      ),
    ).rejects.toThrow(ModelResponseValidationError);
  });

  it("extracts fenced JSON even when the model adds prose around the fence", async () => {
    process.env.SIDECAR_FAST_MODEL = "fast-model";
    const fetch = async () =>
      new Response(
        JSON.stringify({
          model: "fast-model",
          usage: { prompt_tokens: 5, completion_tokens: 6 },
          choices: [
            {
              message: {
                role: "assistant",
                content:
                  'Here is the JSON you asked for:\n```json\n{"value":"ok"}\n```\nLet me know if you need more.',
              },
            },
          ],
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    const client = new OpenAI({
      apiKey: "test-key",
      baseURL: "https://example.test/v1",
      fetch,
    });
    const router = new ModelRouter({ client });

    const completion = await router.completeJson(
      "pr_summary",
      [{ role: "user", content: "Summarize this PR" }],
      schema,
    );

    expect(completion.data.value).toBe("ok");
  });
});
