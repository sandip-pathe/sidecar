import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { collectSlopFindings } from "./oracles/slopDetector.js";
import {
  loadGovernancePolicyFromDefaultBranch,
  parsePolicyDirectives,
  policyAllowsAutoMerge,
} from "./policy.js";
import { runVerify } from "./verify.js";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const MCP_SERVER_NAME = "sidecar";
export const MCP_SERVER_VERSION = "0.1.0";

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    additionalProperties: false;
  };
}

export interface McpContentBlock {
  type: "text";
  text: string;
}

export interface McpToolCallResult {
  content: McpContentBlock[];
  structuredContent?: unknown;
  isError?: boolean;
}

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "sidecar_verify_diff",
    description:
      "Run all five deterministic oracles (blast radius, lint, typecheck, real tests, slop detector) against the current branch diff and return structured JSON verdicts.",
    inputSchema: {
      type: "object",
      properties: {
        repoPath: {
          type: "string",
          description:
            "Repository path. Defaults to the server's working directory.",
        },
        baseRef: {
          type: "string",
          description:
            "Git ref to diff against. Defaults to origin/main, main, then HEAD.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "sidecar_scan_slop",
    description:
      "Run the TypeScript, Python, and Agentic Security slop detector and return findings with file, line, rule, and fingerprint.",
    inputSchema: {
      type: "object",
      properties: {
        repoPath: {
          type: "string",
          description:
            "Repository path. Defaults to the server's working directory.",
        },
        paths: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional repository-relative paths to scan. Defaults to the whole repository.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "sidecar_get_policy",
    description:
      "Return the active governance policy loaded strictly from the main branch (.sidecar/config/{apply,approve,merge,risk}.md).",
    inputSchema: {
      type: "object",
      properties: {
        repoPath: {
          type: "string",
          description:
            "Repository path. Defaults to the server's working directory.",
        },
      },
      additionalProperties: false,
    },
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toolResult(
  payload: unknown,
  isError = false,
): McpToolCallResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload, null, 2),
      },
    ],
    structuredContent: payload,
    ...(isError ? { isError: true } : {}),
  };
}

function resolveToolRepoPath(
  args: Record<string, unknown>,
  defaultRepoPath: string,
): string {
  const requested =
    typeof args.repoPath === "string" ? args.repoPath.trim() : "";
  return resolve(requested.length > 0 ? requested : defaultRepoPath);
}

export async function callMcpTool(
  name: string,
  args: Record<string, unknown>,
  defaultRepoPath: string,
): Promise<McpToolCallResult> {
  const repoPath = resolveToolRepoPath(args, defaultRepoPath);

  if (name === "sidecar_verify_diff") {
    const baseRef =
      typeof args.baseRef === "string" ? args.baseRef : undefined;
    const result = await runVerify({ repoPath, baseRef });
    return toolResult(result);
  }

  if (name === "sidecar_scan_slop") {
    const paths = Array.isArray(args.paths)
      ? args.paths.filter(
          (item): item is string => typeof item === "string",
        )
      : undefined;
    const findings = collectSlopFindings(repoPath, paths);
    return toolResult({
      repoPath,
      scannedPaths: paths ?? "all",
      count: findings.length,
      findings,
    });
  }

  if (name === "sidecar_get_policy") {
    const policy = await loadGovernancePolicyFromDefaultBranch({
      repoPath,
      defaultBranch: "main",
    });
    const directives: Record<string, Record<string, string>> = {};

    for (const file of policy.files) {
      directives[file.name] = parsePolicyDirectives(file.content);
    }

    return toolResult({
      defaultBranch: policy.defaultBranch,
      files: policy.files,
      missingFiles: policy.missingFiles,
      autoMergeAllowed: policyAllowsAutoMerge(policy),
      directives,
    });
  }

  return toolResult(
    { error: `Unknown Sidecar MCP tool: ${name}` },
    true,
  );
}

export interface McpServerOptions {
  repoPath: string;
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message },
  };
}

function jsonRpcResult(
  id: string | number | null,
  result: unknown,
): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    result,
  };
}

export async function handleMcpMessage(
  message: unknown,
  options: McpServerOptions,
): Promise<Record<string, unknown> | null> {
  if (!isRecord(message)) {
    return jsonRpcError(null, -32600, "Invalid Request");
  }

  const id =
    typeof message.id === "string" || typeof message.id === "number"
      ? message.id
      : null;
  const hasId = message.id !== undefined;
  const method = typeof message.method === "string" ? message.method : "";

  if (message.jsonrpc !== "2.0" || method.length === 0) {
    return jsonRpcError(id, -32600, "Invalid Request");
  }

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return null;
  }

  const respond = (result: unknown): Record<string, unknown> | null =>
    hasId ? jsonRpcResult(id, result) : null;

  if (method === "initialize") {
    return respond({
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {
        tools: {},
      },
      serverInfo: {
        name: MCP_SERVER_NAME,
        version: MCP_SERVER_VERSION,
      },
      instructions:
        "Sidecar exposes deterministic verification tools. The model proposes; the oracles decide.",
    });
  }

  if (method === "ping") {
    return respond({});
  }

  if (method === "tools/list") {
    return respond({ tools: MCP_TOOLS });
  }

  if (method === "tools/call") {
    const params = isRecord(message.params) ? message.params : {};
    const toolName =
      typeof params.name === "string" ? params.name : "";
    const toolArgs = isRecord(params.arguments) ? params.arguments : {};

    if (
      !MCP_TOOLS.some((tool) => tool.name === toolName)
    ) {
      return jsonRpcError(
        id,
        -32602,
        `Unknown tool: ${toolName}`,
      );
    }

    try {
      const result = await callMcpTool(
        toolName,
        toolArgs,
        options.repoPath,
      );
      return respond(result);
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : String(error);
      return respond(
        toolResult({ error: reason }, true),
      );
    }
  }

  return jsonRpcError(id, -32601, `Method not found: ${method}`);
}

export interface StartMcpServerOptions {
  repoPath?: string | undefined;
  input?: NodeJS.ReadableStream | undefined;
  output?: NodeJS.WritableStream | undefined;
}

export async function startMcpServer(
  options: StartMcpServerOptions = {},
): Promise<void> {
  const repoPath = resolve(options.repoPath ?? process.cwd());
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const lines = createInterface({
    input,
    crlfDelay: Infinity,
  });

  for await (const line of lines) {
    if (line.trim().length === 0) {
      continue;
    }

    let message: unknown;

    try {
      message = JSON.parse(line) as unknown;
    } catch {
      output.write(
        `${JSON.stringify(jsonRpcError(null, -32700, "Parse error"))}\n`,
      );
      continue;
    }

    const response = await handleMcpMessage(message, { repoPath });

    if (response !== null) {
      output.write(`${JSON.stringify(response)}\n`);
    }
  }
}
