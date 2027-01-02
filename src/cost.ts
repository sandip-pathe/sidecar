import type { ProposerUsage } from "./types.js";

function parseRate(name: string): number | null {
  const parsed = Number.parseFloat(process.env[name] ?? "");
  return Number.isFinite(parsed) ? parsed : null;
}

export function usdRateConfigured(): boolean {
  return (
    parseRate("FIREWORKS_INPUT_USD_PER_MILLION") !== null &&
    parseRate("FIREWORKS_OUTPUT_USD_PER_MILLION") !== null
  );
}

export function usageCostUsd(usage: ProposerUsage): number {
  const inputRate = parseRate("FIREWORKS_INPUT_USD_PER_MILLION");
  const outputRate = parseRate("FIREWORKS_OUTPUT_USD_PER_MILLION");
  const inputCost =
    inputRate === null ? 0 : (usage.promptTokens / 1_000_000) * inputRate;
  const outputCost =
    outputRate === null ? 0 : (usage.completionTokens / 1_000_000) * outputRate;

  return inputCost + outputCost;
}

// USD is only honest when per-million rates are configured; otherwise the
// amount is a placeholder, not "free". Exact tokens are always reported.
export function costUsdNote(
  costUsd: number,
  rateConfigured = usdRateConfigured(),
): string {
  if (costUsd > 0 || rateConfigured) {
    return "(estimated USD from configured token rates)";
  }
  return "(USD rate not configured — exact tokens are reported above)";
}

export function costUsdLabel(
  costUsd: number,
  rateConfigured = usdRateConfigured(),
): string {
  return `$${costUsd.toFixed(4)} ${costUsdNote(costUsd, rateConfigured)}`;
}
