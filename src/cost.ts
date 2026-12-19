import type { ProposerUsage } from "./types.js";

export function usageCostUsd(usage: ProposerUsage): number {
  const inputRate = Number.parseFloat(
    process.env.FIREWORKS_INPUT_USD_PER_MILLION ?? "",
  );
  const outputRate = Number.parseFloat(
    process.env.FIREWORKS_OUTPUT_USD_PER_MILLION ?? "",
  );
  const inputCost = Number.isFinite(inputRate)
    ? (usage.promptTokens / 1_000_000) * inputRate
    : 0;
  const outputCost = Number.isFinite(outputRate)
    ? (usage.completionTokens / 1_000_000) * outputRate
    : 0;

  return inputCost + outputCost;
}
