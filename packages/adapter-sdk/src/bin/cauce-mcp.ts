#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createEmissionMcpServer } from "../sdk/mcp-emission/server.js";

const ENDPOINT = "CAUCE_EMISSION_SOCKET_PATH";

// OpenClaw starts stdio MCP servers with a scrubbed environment that drops the turn endpoint. The harness that
// spawned this server still holds it; without it every call lands on the alias socket and its unique legacy turn.
function harnessEndpoint(): string | undefined {
  try {
    return readFileSync(`/proc/${String(process.ppid)}/environ`, "utf8").split("\0")
      .find((entry) => entry.startsWith(`${ENDPOINT}=`))?.slice(ENDPOINT.length + 1);
  } catch {
    return undefined;
  }
}

const socketPath = process.env[ENDPOINT] ?? harnessEndpoint() ?? process.argv[2];
if (socketPath === undefined || !isAbsolute(socketPath) || socketPath.includes("\0") || socketPath.trim() !== socketPath) throw new Error("Usage: cauce-mcp /absolute/alias-state/mcp-emission.sock");
await createEmissionMcpServer(socketPath).connect(new StdioServerTransport());
