import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { commandOnPath } from "./onboarding.js";
import { GOVERNANCE_POLICY_FILES } from "./policy.js";
import { readShiftConfig } from "./shiftConfig.js";

export type DoctorStatus = "pass" | "warn" | "fail";

export interface DoctorCheck {
  name: string;
  status: DoctorStatus;
  detail: string;
}

export interface DoctorResult {
  ok: boolean;
  checks: DoctorCheck[];
}

export interface DoctorOptions {
  repoPath: string;
  env?: NodeJS.ProcessEnv | undefined;
  nodeVersion?: string | undefined;
  commandExists?: ((command: string) => boolean) | undefined;
}

const MIN_NODE_MAJOR = 22;
function isSet(value: string | undefined): boolean {
  return value !== undefined && value.trim().length > 0;
}

// Secrets are only ever reported as set / not set by name.
export function runDoctor(options: DoctorOptions): DoctorResult {
  const repoPath = resolve(options.repoPath);
  const env = options.env ?? process.env;
  const commandExists =
    options.commandExists ?? ((command: string) => commandOnPath(command, env));
  const checks: DoctorCheck[] = [];

  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const nodeMajor = Number.parseInt(nodeVersion.split(".")[0] ?? "0", 10);
  checks.push(
    nodeMajor >= MIN_NODE_MAJOR
      ? {
          name: "node",
          status: "pass",
          detail: `v${nodeVersion} (>= ${MIN_NODE_MAJOR})`,
        }
      : {
          name: "node",
          status: "fail",
          detail: `v${nodeVersion} is below the required Node ${MIN_NODE_MAJOR}+`,
        },
  );

  checks.push(
    commandExists("gh")
      ? { name: "gh", status: "pass", detail: "gh CLI found (optional: PRs, review, ci-fix)" }
      : {
          name: "gh",
          status: "warn",
          detail: "gh CLI not found (optional: needed for --open-pr, review, and ci-fix)",
        },
  );

  checks.push(
    commandExists("tirion")
      ? { name: "tirion", status: "pass", detail: "tirion worker found on PATH" }
      : {
          name: "tirion",
          status: "warn",
          detail:
            "tirion worker not found (set TIRION_BIN, or use --worker api only in CI/tests)",
        },
  );

  const openAiKeySet = isSet(env.OPENAI_API_KEY);
  const fireworksConfigured =
    isSet(env.FIREWORKS_API_KEY) && isSet(env.FIREWORKS_MODEL);
  checks.push(
    openAiKeySet || fireworksConfigured
      ? {
          name: "keys",
          status: "pass",
          detail: openAiKeySet
            ? "OPENAI_API_KEY set"
            : "FIREWORKS_API_KEY and FIREWORKS_MODEL set",
        }
      : {
          name: "keys",
          status: "warn",
          detail:
            "Model-backed features are optional; add OPENAI_API_KEY for gpt-6-luna, or both FIREWORKS_API_KEY and FIREWORKS_MODEL for the explicit Fireworks provider. Keyless verification and demo still work.",
        },
  );

  const missingConfig = GOVERNANCE_POLICY_FILES.filter(
    (fileName) => !existsSync(join(repoPath, ".sidecar/config", fileName)),
  );
  checks.push(
    missingConfig.length === 0
      ? {
          name: "config",
          status: "pass",
          detail: ".sidecar/config policy files present",
        }
      : {
          name: "config",
          status: "fail",
          detail: `missing ${missingConfig
            .map((fileName) => `.sidecar/config/${fileName}`)
            .join(", ")} (run \`sidecar init --repo .\`)`,
        },
  );

  const shiftConfig = readShiftConfig(repoPath);
  checks.push(
    shiftConfig === null
      ? {
          name: "shift",
          status: "warn",
          detail: "optional night runs are not configured (run `sidecar init --night` to opt in); keyless verify and demo still work",
        }
      : {
          name: "shift",
          status: "pass",
          detail: `window ${shiftConfig.maxWindowHours}h, budget $${shiftConfig.maxBudgetUsd}, reserve ${shiftConfig.reserveUsd}, worker ${shiftConfig.worker}`,
        },
  );

  const webhookConfigured =
    isSet(env.WEBHOOK_URL) ||
    (shiftConfig?.webhookUrl !== undefined &&
      shiftConfig.webhookUrl.length > 0);
  checks.push(
    webhookConfigured
      ? { name: "webhook", status: "pass", detail: "morning report webhook configured" }
      : {
          name: "webhook",
          status: "warn",
          detail: "webhook not configured (optional: WEBHOOK_URL or shift.md webhook-url)",
        },
  );

  return {
    ok: checks.every((check) => check.status !== "fail"),
    checks,
  };
}
