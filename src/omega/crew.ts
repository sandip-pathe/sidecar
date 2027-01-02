import { defineCrew } from "@future-agi/omega-core";
import type { JsonValue } from "@future-agi/omega-core";
import { agent, createOmega, tool } from "@future-agi/omega-sdk";
import { redactValue } from "../redact.js";
import { DeterministicOmegaProvider } from "./provider.js";

export const SIDECAR_AGENT_IDS = [
  "scout",
  "mechanic",
  "gatekeeper",
] as const;

export type SidecarAgentId = (typeof SIDECAR_AGENT_IDS)[number];

export interface SidecarCrewHandlers {
  scout: () => Promise<unknown> | unknown;
  mechanic: () => Promise<unknown> | unknown;
  gatekeeper: () => Promise<unknown> | unknown;
}

export interface SidecarCrewOptions {
  handlers: SidecarCrewHandlers;
  onHandoff?:
    | ((from: SidecarAgentId, to: SidecarAgentId, issueId: string) => void)
    | undefined;
}

export interface SidecarCrewRunInput {
  runId: string;
  issueId: string;
}

export interface SidecarCrewRunResult {
  runId: string;
  issueId: string;
  agentOrder: SidecarAgentId[];
  handoffs: string[];
  outputs: {
    scout: unknown;
    mechanic: unknown;
    gatekeeper: unknown;
  };
  tasks: ReadonlyArray<{
    id: string;
    agentId: string;
    attempts: number;
  }>;
}

function toJsonValue(value: unknown): JsonValue {
  const serialized = JSON.stringify(redactValue(value));
  return serialized === undefined
    ? null
    : (JSON.parse(serialized) as JsonValue);
}

function parseTaskOutput(output: JsonValue): unknown {
  if (typeof output !== "string") {
    return output;
  }

  try {
    return JSON.parse(output) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Omega crew returned non-JSON output: ${message}`, {
      cause: error,
    });
  }
}

function taskOutput(
  tasks: ReadonlyArray<{ id: string; output: JsonValue }>,
  id: SidecarAgentId,
): unknown {
  const task = tasks.find((candidate) => candidate.id === id);

  if (task === undefined) {
    throw new Error(`Omega crew task missing: ${id}`);
  }

  return parseTaskOutput(task.output);
}

export function createSidecarOmegaCrew(options: SidecarCrewOptions) {
  let currentIssueId = "unknown";
  const provider = new DeterministicOmegaProvider();

  const scoutTool = tool({
    name: "scout_chore_queue",
    description:
      "Run local deterministic scanners, deduplicate findings, and persist the prioritized chore queue.",
    execute: async () => {
      const output = await options.handlers.scout();
      options.onHandoff?.("scout", "mechanic", currentIssueId);
      return toJsonValue(output);
    },
  });

  const mechanicTool = tool({
    name: "mechanic_apply_fix",
    description:
      "Create an isolated sidecar branch and invoke the headless Tirion coding worker for the current issue.",
    execute: async () => {
      const output = await options.handlers.mechanic();
      options.onHandoff?.("mechanic", "gatekeeper", currentIssueId);
      return toJsonValue(output);
    },
  });

  const gatekeeperTool = tool({
    name: "gatekeeper_verify",
    description:
      "Run the five deterministic oracles and commit or quarantine the patch.",
    execute: async () => {
      const output = await options.handlers.gatekeeper();
      return toJsonValue(output);
    },
  });

  const app = createOmega({
    providers: [provider],
    agents: [
      agent({
        id: "scout",
        name: "Scout Agent",
        description:
          "Finds local deterministic chore candidates.",
        instructions:
          "Run the scout tool, return its JSON queue, then hand the queue to the mechanic.",
        model: provider.id,
        tools: [scoutTool],
        handoffs: ["mechanic"],
      }),
      agent({
        id: "mechanic",
        name: "Mechanic Agent",
        description:
          "Fixes one scouted issue on an isolated sidecar branch with Tirion.",
        instructions:
          "Run the mechanic tool for the current issue, return its JSON result, then hand off to the gatekeeper.",
        model: provider.id,
        tools: [mechanicTool],
        handoffs: ["gatekeeper"],
      }),
      agent({
        id: "gatekeeper",
        name: "Gatekeeper Agent",
        description: "Verifies patches with five deterministic oracles.",
        instructions:
          "Run the gatekeeper tool for the current issue and return its JSON verdict.",
        model: provider.id,
        tools: [gatekeeperTool],
      }),
    ],
  });

  const crew = defineCrew({
    app,
    tasks: [
      {
        id: "scout",
        agent: "scout",
        description:
          "Scout repository for run {runId} and issue {issueId}; produce the prioritized chore queue.",
        expectedOutput: "JSON chore queue",
        context: [],
      },
      {
        id: "mechanic",
        agent: "mechanic",
        description:
          "Fix issue {issueId} for run {runId} on isolated branch sidecar/{issueId}.",
        expectedOutput: "JSON mechanic execution result",
        context: ["scout"],
      },
      {
        id: "gatekeeper",
        agent: "gatekeeper",
        description:
          "Verify issue {issueId} for run {runId} with five deterministic oracles.",
        expectedOutput: "JSON gatekeeper verdict",
        context: ["scout", "mechanic"],
      },
    ],
  });

  return {
    app,
    crew,
    async run(input: SidecarCrewRunInput): Promise<SidecarCrewRunResult> {
      currentIssueId = input.issueId;
      const result = await crew.kickoff({
        runId: input.runId,
        issueId: input.issueId,
      });
      const agentOrder = result.tasks.map(
        (task) => task.agentId as SidecarAgentId,
      );

      return {
        runId: input.runId,
        issueId: input.issueId,
        agentOrder,
        handoffs: [
          "Scout -> Mechanic",
          "Mechanic -> Gatekeeper",
          "Gatekeeper -> Reporter",
        ],
        outputs: {
          scout: taskOutput(result.tasks, "scout"),
          mechanic: taskOutput(result.tasks, "mechanic"),
          gatekeeper: taskOutput(result.tasks, "gatekeeper"),
        },
        tasks: result.tasks.map((task) => ({
          id: task.id,
          agentId: task.agentId,
          attempts: task.attempts,
        })),
      };
    },
  };
}
