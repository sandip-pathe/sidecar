import type {
  JsonValue,
  ModelProvider,
  ModelRequest,
  ModelResponse,
} from "@future-agi/omega-core";

function stringifyContent(
  content: string | readonly { readonly text?: string }[],
): string {
  if (typeof content === "string") {
    return content;
  }

  return content
    .map((part) => part.text ?? "")
    .filter((part) => part.length > 0)
    .join("\n");
}

export class DeterministicOmegaProvider implements ModelProvider {
  public readonly id = "sidecar-deterministic";
  public readonly supports = ["text"] as const;
  public readonly billing = "free" as const;
  public readonly billingSource = "caller" as const;
  private callCounter = 0;

  public async generate(request: ModelRequest): Promise<ModelResponse> {
    const toolMessages = request.messages.filter(
      (message) => message.role === "tool",
    );
    const lastToolMessage = toolMessages.at(-1);
    const usage = { inputTokens: 1, outputTokens: 1 };

    if (lastToolMessage !== undefined) {
      return {
        content: stringifyContent(
          lastToolMessage.content as string | readonly { readonly text?: string }[],
        ),
        usage,
      };
    }

    const firstTool = request.tools[0];

    if (firstTool === undefined) {
      const errorPayload: JsonValue = {
        ok: false,
        error: `No Sidecar tool is available for agent ${request.agent.id}`,
      };
      return {
        content: JSON.stringify(errorPayload),
        usage,
      };
    }

    this.callCounter += 1;

    return {
      content: "",
      toolCalls: [
        {
          id: `sidecar-${request.agent.id}-${this.callCounter}`,
          name: firstTool.name,
          arguments: {},
        },
      ],
      usage,
    };
  }
}
