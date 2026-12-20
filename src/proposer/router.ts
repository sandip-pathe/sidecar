import OpenAI from "openai";
import { z } from "zod";
import type {
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import { redactValue } from "../redact.js";
import type {
  CostLedgerSnapshot,
  ModelTask,
  ModelTier,
  ModelUsageRecord,
} from "../types.js";

export const DEFAULT_FIREWORKS_BASE_URL =
  "https://api.fireworks.ai/inference/v1";

export const DEFAULT_FIREWORKS_MODEL =
  "accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast";

export const FAST_MODEL_TASKS: ReadonlySet<ModelTask> = new Set([
  "pr_summary",
  "risk_triage",
  "flake_classification",
  "rule_matching",
]);

export interface ModelRoute {
  task: ModelTask;
  tier: ModelTier;
  modelId: string;
}

export interface ModelRouterOptions {
  apiKey?: string | undefined;
  baseURL?: string | undefined;
  fastModel?: string | undefined;
  strongModel?: string | undefined;
  fallbackModel?: string | undefined;
  client?: OpenAI | undefined;
}

export interface ModelPricing {
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
}

export interface ModelCompletion<T> {
  data: T;
  modelId: string;
  tier: ModelTier;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  latencyMs: number;
}

export class ModelUsageMissingError extends Error {
  public constructor(modelId: string) {
    super(`Model ${modelId} did not return exact token usage`);
    this.name = "ModelUsageMissingError";
  }
}

export class ModelResponseValidationError extends Error {
  public constructor(details: string) {
    super(`Model response failed schema validation: ${details}`);
    this.name = "ModelResponseValidationError";
  }
}

function stripJsonFence(content: string): string {
  const trimmed = content.trim();
  const wholeFence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (wholeFence?.[1] !== undefined) {
    return wholeFence[1].trim();
  }

  const embeddedFence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (embeddedFence?.[1] !== undefined) {
    return embeddedFence[1].trim();
  }

  return trimmed;
}

function parseJsonContent(content: string | null | undefined): unknown {
  if (
    content === null ||
    content === undefined ||
    content.trim().length === 0
  ) {
    throw new ModelResponseValidationError("model response content is empty");
  }

  try {
    return JSON.parse(stripJsonFence(content)) as unknown;
  } catch (error) {
    const details = error instanceof Error ? error.message : String(error);
    throw new ModelResponseValidationError(details);
  }
}

function rateFor(
  tier: ModelTier,
  kind: "INPUT" | "OUTPUT",
): number | null {
  const tierRate = Number.parseFloat(
    process.env[`SIDECAR_${tier.toUpperCase()}_${kind}_USD_PER_MILLION`] ?? "",
  );
  if (Number.isFinite(tierRate)) {
    return tierRate;
  }

  const fallbackRate = Number.parseFloat(
    process.env[`FIREWORKS_${kind}_USD_PER_MILLION`] ?? "",
  );
  return Number.isFinite(fallbackRate) ? fallbackRate : null;
}

export function estimateModelCostUsd(
  promptTokens: number,
  completionTokens: number,
  tier: ModelTier,
): number {
  const inputRate = rateFor(tier, "INPUT");
  const outputRate = rateFor(tier, "OUTPUT");
  const inputCost =
    inputRate === null ? 0 : (promptTokens / 1_000_000) * inputRate;
  const outputCost =
    outputRate === null ? 0 : (completionTokens / 1_000_000) * outputRate;
  return inputCost + outputCost;
}

export function resolveModelForTask(
  task: ModelTask,
  options: Pick<
    ModelRouterOptions,
    "fastModel" | "strongModel" | "fallbackModel"
  > = {},
): ModelRoute {
  const tier: ModelTier = FAST_MODEL_TASKS.has(task) ? "fast" : "strong";
  const fallbackModel =
    options.fallbackModel?.trim() ||
    process.env.FIREWORKS_MODEL?.trim() ||
    DEFAULT_FIREWORKS_MODEL;

  const modelId =
    tier === "fast"
      ? options.fastModel?.trim() ||
        process.env.SIDECAR_FAST_MODEL?.trim() ||
        fallbackModel
      : options.strongModel?.trim() ||
        process.env.SIDECAR_STRONG_MODEL?.trim() ||
        fallbackModel;

  return { task, tier, modelId };
}

export class ModelUsageLedger {
  private readonly records: ModelUsageRecord[] = [];

  public record(record: Omit<ModelUsageRecord, "timestamp">): void {
    this.records.push({
      ...record,
      timestamp: new Date().toISOString(),
    });
  }

  public snapshot(): CostLedgerSnapshot {
    return {
      records: [...this.records],
      promptTokens: this.records.reduce(
        (total, record) => total + record.promptTokens,
        0,
      ),
      completionTokens: this.records.reduce(
        (total, record) => total + record.completionTokens,
        0,
      ),
      costUsd: this.records.reduce(
        (total, record) => total + record.costUsd,
        0,
      ),
    };
  }
}

export class ModelRouter {
  private readonly client: OpenAI;
  private readonly options: Omit<ModelRouterOptions, "client">;
  private readonly ledger: ModelUsageLedger;

  public constructor(options: ModelRouterOptions = {}) {
    const apiKey =
      options.apiKey?.trim() ||
      process.env.FIREWORKS_API_KEY?.trim() ||
      process.env.NEXUS_API_KEY?.trim();

    if (options.client === undefined && (apiKey === undefined || apiKey.length === 0)) {
      throw new Error(
        "Set FIREWORKS_API_KEY or NEXUS_API_KEY to use the Fireworks proposer.",
      );
    }

    this.options = {
      apiKey: options.apiKey,
      baseURL: options.baseURL,
      fastModel: options.fastModel,
      strongModel: options.strongModel,
      fallbackModel: options.fallbackModel,
    };
    this.client =
      options.client ??
      new OpenAI({
        apiKey,
        baseURL:
          options.baseURL ??
          process.env.FIREWORKS_BASE_URL ??
          DEFAULT_FIREWORKS_BASE_URL,
      });
    this.ledger = new ModelUsageLedger();
  }

  public route(task: ModelTask): ModelRoute {
    return resolveModelForTask(task, this.options);
  }

  public usageSnapshot(): CostLedgerSnapshot {
    return this.ledger.snapshot();
  }

  public async completeJson<T>(
    task: ModelTask,
    messages: readonly ChatCompletionMessageParam[],
    schema: z.ZodType<T>,
  ): Promise<ModelCompletion<T>> {
    const route = this.route(task);
    const startedAt = Date.now();
    const response = await this.client.chat.completions.create({
      model: route.modelId,
      response_format: { type: "json_object" },
      messages: redactValue([...messages]),
    });

    const usage = response.usage;
    if (
      usage === undefined ||
      usage === null ||
      typeof usage.prompt_tokens !== "number" ||
      typeof usage.completion_tokens !== "number"
    ) {
      throw new ModelUsageMissingError(route.modelId);
    }

    const latencyMs = Date.now() - startedAt;
    const costUsd = estimateModelCostUsd(
      usage.prompt_tokens,
      usage.completion_tokens,
      route.tier,
    );
    const modelId = response.model ?? route.modelId;

    this.ledger.record({
      task,
      tier: route.tier,
      modelId,
      promptTokens: usage.prompt_tokens,
      completionTokens: usage.completion_tokens,
      costUsd,
      latencyMs,
    });

    const parsed = schema.safeParse(
      parseJsonContent(response.choices[0]?.message?.content),
    );

    if (!parsed.success) {
      throw new ModelResponseValidationError(parsed.error.message);
    }

    return {
      data: parsed.data,
      modelId,
      tier: route.tier,
      promptTokens: usage.prompt_tokens,
      completionTokens: usage.completion_tokens,
      costUsd,
      latencyMs,
    };
  }
}
