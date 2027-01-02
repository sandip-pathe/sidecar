import { describe, expect, it } from "vitest";
import {
  SIDECAR_AGENT_IDS,
  createSidecarOmegaCrew,
} from "../src/omega/crew.js";

describe("Omega three-agent Sidecar crew", () => {
  it("hands work Scout -> Mechanic -> Gatekeeper through explicit Omega agents", async () => {
    const calls: string[] = [];
    const handoffs: string[] = [];
    const crew = createSidecarOmegaCrew({
      handlers: {
        scout: () => {
          calls.push("scout");
          return { queue: [{ id: "issue-1" }] };
        },
        mechanic: () => {
          calls.push("mechanic");
          return { issueId: "issue-1", branch: "sidecar/issue-1" };
        },
        gatekeeper: () => {
          calls.push("gatekeeper");
          return { issueId: "issue-1", passed: true };
        },
      },
      onHandoff: (from, to) => {
        handoffs.push(`${from}->${to}`);
      },
    });

    expect(SIDECAR_AGENT_IDS).toEqual(["scout", "mechanic", "gatekeeper"]);
    expect(crew.app.getAgent("scout").id).toBe("scout");
    expect(crew.app.getAgent("mechanic").id).toBe("mechanic");
    expect(crew.app.getAgent("gatekeeper").id).toBe("gatekeeper");

    const result = await crew.run({
      runId: "run-crew-1",
      issueId: "issue-1",
    });

    expect(calls).toEqual(["scout", "mechanic", "gatekeeper"]);
    expect(handoffs).toEqual(["scout->mechanic", "mechanic->gatekeeper"]);
    expect(result.agentOrder).toEqual(["scout", "mechanic", "gatekeeper"]);
    expect(result.tasks.map((task) => task.id)).toEqual([
      "scout",
      "mechanic",
      "gatekeeper",
    ]);
    expect(result.handoffs).toEqual([
      "Scout -> Mechanic",
      "Mechanic -> Gatekeeper",
      "Gatekeeper -> Reporter",
    ]);
    expect(result.outputs).toEqual({
      scout: { queue: [{ id: "issue-1" }] },
      mechanic: { issueId: "issue-1", branch: "sidecar/issue-1" },
      gatekeeper: { issueId: "issue-1", passed: true },
    });
  });
});
