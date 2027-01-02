import OpenAI from "openai";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { redactValue } from "../redact.js";
import { PatchProposalSchema } from "../types.js";
import type {
  CompactLLMContext,
  IssueItem,
  MemoryLesson,
  PatchProposal,
  ProposerUsage,
} from "../types.js";
import {
  ModelResponseValidationError,
  ModelRouter,
} from "./router.js";

export {
  DEFAULT_FIREWORKS_BASE_URL,
  DEFAULT_FIREWORKS_MODEL,
} from "./router.js";

export interface ProposerRequest {
  issue: IssueItem;
  repoPath: string;
  attempt: number;
  memoryLessons: readonly MemoryLesson[];
  priorFailure?: string | undefined;
  context?: CompactLLMContext | undefined;
}

export interface ProposerResult {
  proposal: PatchProposal;
  usage: ProposerUsage;
  latencyMs: number;
  modelId: string;
}

export interface Proposer {
  propose(request: ProposerRequest): Promise<ProposerResult>;
}

export interface FireworksProposerOptions {
  apiKey?: string | undefined;
  baseURL?: string | undefined;
  model?: string | undefined;
  temperature?: number | undefined;
  maxTokens?: number | undefined;
  client?: OpenAI | undefined;
}

export class ProposalValidationError extends Error {
  public readonly attempts: number;

  public constructor(attempts: number, details: string) {
    super(
      `Fireworks proposer returned invalid JSON after ${attempts} attempt(s): ${details}`,
    );
    this.name = "ProposalValidationError";
    this.attempts = attempts;
  }
}

export class FireworksProposer implements Proposer {
  private readonly router: ModelRouter;

  public constructor(options: FireworksProposerOptions = {}) {
    this.router = new ModelRouter({
      apiKey: options.apiKey,
      baseURL: options.baseURL,
      strongModel: options.model,
      fallbackModel: options.model,
      temperature: options.temperature,
      maxTokens: options.maxTokens,
      client: options.client,
    });
  }

  public async propose(request: ProposerRequest): Promise<ProposerResult> {
    const startedAt = Date.now();
    const redactedRequest = redactValue(request);
    const systemPrompt = [
      "You are Sidecar, a deterministic code-hardening proposer.",
      "Return only JSON matching this shape:",
      '{"summary":string,"edits":[{"path":string,"search":string,"replace":string} | {"path":string,"content":string}],"rationale":string}',
      "Use relative repository paths. Never invent absolute paths or secrets.",
      "Only edit paths listed in context.repoFiles and prefer search/replace edits based on the provided file contents.",
    ].join("\n");
    const userPrompt = JSON.stringify(redactedRequest, null, 2);
    const messages: ChatCompletionMessageParam[] = [
      {
        role: "system",
        content: systemPrompt,
      },
      {
        role: "user",
        content: userPrompt,
      },
    ];
    let lastError: unknown;
    const startingRecordCount =
      this.router.usageSnapshot().records.length;

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const completion = await this.router.completeJson(
          "patch_generation",
          messages,
          PatchProposalSchema,
        );
        const usageRecords = this.router
          .usageSnapshot()
          .records.slice(startingRecordCount);
        const promptTokens = usageRecords.reduce(
          (total, record) => total + record.promptTokens,
          0,
        );
        const completionTokens = usageRecords.reduce(
          (total, record) => total + record.completionTokens,
          0,
        );
        const costUsd = usageRecords.reduce(
          (total, record) => total + record.costUsd,
          0,
        );

        return {
          proposal: completion.data,
          usage: {
            promptTokens,
            completionTokens,
            costUsd,
          },
          latencyMs: Date.now() - startedAt,
          modelId: completion.modelId,
        };
      } catch (error) {
        if (!(error instanceof ModelResponseValidationError)) {
          throw error;
        }
        lastError = error;
      }
    }

    const details =
      lastError instanceof Error ? lastError.message : String(lastError);
    throw new ProposalValidationError(2, details);
  }
}
