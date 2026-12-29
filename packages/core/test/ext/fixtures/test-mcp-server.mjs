import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({
  name: "navis-test-mcp-server",
  version: "0.1.0",
});

server.registerTool(
  "echo",
  {
    description: "Echoes the provided message and reports resolved secret env",
    inputSchema: {
      message: z.string(),
    },
  },
  async ({ message }) => ({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          echo: message,
          secretSeen: process.env.TEST_MCP_SECRET ?? null,
        }),
      },
    ],
  }),
);

server.registerTool(
  "big_output",
  {
    description: "Returns a large payload exceeding 32 KB for truncation testing",
    inputSchema: {
      sizeBytes: z.number().int().positive(),
    },
  },
  async ({ sizeBytes }) => ({
    content: [
      {
        type: "text",
        text: `HEAD_MARKER:${"A".repeat(sizeBytes)}:TAIL_MARKER`,
      },
    ],
  }),
);

server.registerTool(
  "fail_tool",
  {
    description: "Returns an MCP tool error payload",
    inputSchema: {
      reason: z.string(),
    },
  },
  async ({ reason }) => ({
    isError: true,
    content: [
      {
        type: "text",
        text: `Tool failed: ${reason}`,
      },
    ],
  }),
);

const transport = new StdioServerTransport();
await server.connect(transport);
