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

export const DEFAULT_OPENAI_MODEL = "gpt-6-luna";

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
  temperature?: number | undefined;
  maxTokens?: number | undefined;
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
  const wholeFence = /^```(?:json)?([\s\S]*?)```$/i.exec(trimmed);
  if (wholeFence?.[1] !== undefined) {
    return wholeFence[1].trim();
  }

  const embeddedFence = /```(?:json)?([\s\S]*?)```/i.exec(trimmed);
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

function fireworksProviderConfigured(): boolean {
  return Boolean(process.env.FIREWORKS_API_KEY?.trim()) &&
    !process.env.OPENAI_API_KEY?.trim();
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

  if (!fireworksProviderConfigured()) {
    return null;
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
  const fireworksModel = process.env.FIREWORKS_MODEL?.trim();
  const fallbackModel =
    options.fallbackModel?.trim() ||
    (fireworksProviderConfigured()
      ? fireworksModel || DEFAULT_FIREWORKS_MODEL
      : DEFAULT_OPENAI_MODEL);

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

const PLACEHOLDER_MODEL_IDS = new Set(["unknown", "todo", "changeme", "model", "none"]);

export class ModelConfigError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ModelConfigError";
  }
}

export function validateModelId(modelId: string, label: string): string {
  const trimmed = modelId.trim();

  if (trimmed.length === 0) {
    throw new ModelConfigError(
      `Missing model ID for ${label}. Set SIDECAR_FAST_MODEL / SIDECAR_STRONG_MODEL or pass --model before running.`,
    );
  }

  if (/\s/.test(trimmed) || PLACEHOLDER_MODEL_IDS.has(trimmed.toLowerCase())) {
    throw new ModelConfigError(
      `Invalid model ID for ${label}: ${JSON.stringify(trimmed)}. Provide a model ID supported by the configured provider.`,
    );
  }

  const known = (process.env.SIDECAR_KNOWN_MODELS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);

  if (known.length > 0 && !known.includes(trimmed)) {
    throw new ModelConfigError(
      `Unknown model ID for ${label}: ${trimmed}. Allowed models (SIDECAR_KNOWN_MODELS): ${known.join(", ")}.`,
    );
  }

  return trimmed;
}

// Fail-fast startup check: validates the fast and strong routes before any
// oracle or scan runs, so a bad model config never burns a shift.
export function validateStartupModelConfig(
  options: Pick<
    ModelRouterOptions,
    "fastModel" | "strongModel" | "fallbackModel"
  > = {},
): { fast: ModelRoute; strong: ModelRoute } {
  const fastRoute = resolveModelForTask("pr_summary", options);
  const strongRoute = resolveModelForTask("patch_generation", options);

  return {
    fast: {
      ...fastRoute,
      modelId: validateModelId(fastRoute.modelId, "fast tasks"),
    },
    strong: {
      ...strongRoute,
      modelId: validateModelId(strongRoute.modelId, "strong tasks"),
    },
  };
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
    const openAiApiKey =
      options.apiKey?.trim() || process.env.OPENAI_API_KEY?.trim();
    const fireworksApiKey = process.env.FIREWORKS_API_KEY?.trim();
    const useFireworks = !openAiApiKey && Boolean(fireworksApiKey);
    const apiKey = useFireworks ? fireworksApiKey : openAiApiKey;
    const fallbackModel =
      options.fallbackModel?.trim() ||
      (useFireworks
        ? process.env.FIREWORKS_MODEL?.trim() || DEFAULT_FIREWORKS_MODEL
        : DEFAULT_OPENAI_MODEL);

    if (options.client === undefined && !apiKey) {
      throw new Error(
        "Set OPENAI_API_KEY to use model-backed repair/review (PowerShell: $env:OPENAI_API_KEY = '<your-key>'). `sidecar verify` and `sidecar demo` need no key. For explicit Fireworks, set FIREWORKS_API_KEY and FIREWORKS_MODEL.",
      );
    }

    this.options = {
      apiKey: options.apiKey,
      baseURL: options.baseURL,
      fastModel: options.fastModel,
      strongModel: options.strongModel,
      fallbackModel,
      temperature: options.temperature ?? 0,
      maxTokens: options.maxTokens ?? 2048,
    };
    this.client =
      options.client ??
      new OpenAI({
        apiKey,
        baseURL:
          options.baseURL?.trim() ||
          (useFireworks
            ? process.env.FIREWORKS_BASE_URL?.trim() || DEFAULT_FIREWORKS_BASE_URL
            : process.env.OPENAI_BASE_URL?.trim() || undefined),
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
      // Pinned for reproducibility (benchmark methodology G-14).
      temperature: this.options.temperature ?? 0,
      max_tokens: this.options.maxTokens ?? 2048,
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
