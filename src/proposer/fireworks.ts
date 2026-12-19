import OpenAI from "openai";
import { redactValue } from "../redact.js";
import {
  PatchProposalSchema,
  ProposerUsageSchema,
} from "../types.js";
import type {
  IssueItem,
  MemoryLesson,
  PatchProposal,
  ProposerUsage,
} from "../types.js";

export const DEFAULT_FIREWORKS_BASE_URL =
  "https://api.fireworks.ai/inference/v1";

export const DEFAULT_FIREWORKS_MODEL =
  "accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast";

export interface ProposerRequest {
  issue: IssueItem;
  repoPath: string;
  attempt: number;
  memoryLessons: readonly MemoryLesson[];
  priorFailure?: string | undefined;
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
  client?: OpenAI | undefined;
}

export class ProposalValidationError extends Error {
  public readonly attempts: number;

  public constructor(attempts: number, details: string) {
    super(`Fireworks proposer returned invalid JSON after ${attempts} attempt(s): ${details}`);
    this.name = "ProposalValidationError";
    this.attempts = attempts;
  }
}

function stripJsonFence(content: string): string {
  const trimmed = content.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);

  if (fenced?.[1] === undefined) {
    return trimmed;
  }

  return fenced[1].trim();
}

function parseProposal(content: string | null | undefined): PatchProposal {
  if (content === null || content === undefined || content.trim().length === 0) {
    throw new Error("model response content is empty");
  }

  const jsonText = stripJsonFence(content);
  const parsed: unknown = JSON.parse(jsonText) as unknown;
  return PatchProposalSchema.parse(parsed);
}

export class FireworksProposer implements Proposer {
  private readonly client: OpenAI;
  private readonly model: string;

  public constructor(options: FireworksProposerOptions = {}) {
    const apiKey =
      options.apiKey?.trim() ||
      process.env.FIREWORKS_API_KEY?.trim() ||
      process.env.NEXUS_API_KEY?.trim();

    if (apiKey === undefined || apiKey.trim().length === 0) {
      throw new Error(
        "Set FIREWORKS_API_KEY or NEXUS_API_KEY to use the Fireworks proposer.",
      );
    }

    const baseURL =
      options.baseURL ??
      process.env.FIREWORKS_BASE_URL ??
      DEFAULT_FIREWORKS_BASE_URL;

    this.model =
      options.model ?? process.env.FIREWORKS_MODEL ?? DEFAULT_FIREWORKS_MODEL;

    this.client =
      options.client ??
      new OpenAI({
        apiKey,
        baseURL,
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
    ].join("\n");
    const userPrompt = JSON.stringify(redactedRequest, null, 2);
    let lastError: unknown;

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const response = await this.client.chat.completions.create({
          model: this.model,
          response_format: { type: "json_object" },
          messages: [
            {
              role: "system",
              content: systemPrompt,
            },
            {
              role: "user",
              content: userPrompt,
            },
          ],
        });

        const modelId = response.model ?? this.model;
        const proposal = parseProposal(
          response.choices[0]?.message?.content ?? null,
        );
        const usage = ProposerUsageSchema.parse({
          promptTokens: response.usage?.prompt_tokens ?? 0,
          completionTokens: response.usage?.completion_tokens ?? 0,
        });

        return {
          proposal,
          usage,
          latencyMs: Date.now() - startedAt,
          modelId,
        };
      } catch (error) {
        lastError = error;
      }
    }

    const details =
      lastError instanceof Error ? lastError.message : String(lastError);
    throw new ProposalValidationError(2, details);
  }
}
