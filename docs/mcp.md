# Sidecar MCP server

`sidecar mcp` starts a lightweight stdio JSON-RPC 2.0 MCP server. It exposes three deterministic tools:

| Tool | What it does |
| --- | --- |
| `sidecar_verify_diff` | Runs all five deterministic oracles against the current branch diff and returns structured JSON verdicts. |
| `sidecar_scan_slop` | Runs the TypeScript, Python, and Agentic Security slop detector and returns findings. |
| `sidecar_get_policy` | Returns the active governance policy loaded strictly from `main`. |

No model calls are made by the MCP tools. The model proposes; the oracles decide.

## Claude Code (`.mcp.json`)

```json
{
  "mcpServers": {
    "sidecar": {
      "type": "stdio",
      "command": "npx",
      "args": ["tsx", "src/cli.ts", "mcp"]
    }
  }
}
```

For a published install, use `"command": "npx", "args": ["sidecar", "mcp"]` instead.

## Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "sidecar": {
      "command": "npx",
      "args": ["tsx", "src/cli.ts", "mcp"]
    }
  }
}
```

## VS Code / Codex (`.vscode/mcp.json`)

```json
{
  "servers": {
    "sidecar": {
      "type": "stdio",
      "command": "npx",
      "args": ["tsx", "src/cli.ts", "mcp"]
    }
  }
}
```

## Try it from a terminal

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"sidecar_scan_slop","arguments":{"repoPath":"."}}}' \
  | npx tsx src/cli.ts mcp
```
