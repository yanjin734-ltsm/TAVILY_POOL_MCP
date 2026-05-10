#!/usr/bin/env node
// Minimal MCP stdio server that exposes a single Tavily-backed web search tool
// and rotates across multiple TAVILY_API_KEY values.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const envKeysRaw = process.env.TAVILY_API_KEYS || "";
const keys = envKeysRaw
  .split(/[\s,;]+/)
  .map((s) => s.trim())
  .filter(Boolean);

if (keys.length === 0) {
  console.error(
    "tavily-pool-mcp: missing TAVILY_API_KEYS env (comma/space separated)"
  );
  process.exit(1);
}

let rr = 0;
function nextKey() {
  const k = keys[rr % keys.length];
  rr = (rr + 1) % Number.MAX_SAFE_INTEGER;
  return k;
}

async function tavilySearch({ query, max_results, search_depth, include_answer, include_raw_content }) {
  const key = nextKey();
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`
    },
    body: JSON.stringify({
      query,
      max_results,
      search_depth,
      include_answer,
      include_raw_content
    })
  });

  // Basic failover: if key is bad/limited, try other keys once each.
  if (!res.ok && (res.status === 401 || res.status === 403 || res.status === 429)) {
    let lastText = await res.text().catch(() => "");
    for (let i = 0; i < Math.min(keys.length - 1, 9); i++) {
      const retryKey = nextKey();
      const retry = await fetch("https://api.tavily.com/search", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${retryKey}`
        },
        body: JSON.stringify({
          query,
          max_results,
          search_depth,
          include_answer,
          include_raw_content
        })
      });
      if (retry.ok) return retry.json();
      lastText = await retry.text().catch(() => lastText);
      if (!(retry.status === 401 || retry.status === 403 || retry.status === 429)) break;
    }
    throw new Error(`Tavily search failed: ${res.status} ${lastText}`);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Tavily search failed: ${res.status} ${text}`);
  }

  return res.json();
}

const SearchArgs = z.object({
  query: z.string().min(1),
  max_results: z.number().int().min(1).max(20).default(5).optional(),
  search_depth: z.enum(["basic", "advanced"]).default("basic").optional(),
  include_answer: z.boolean().default(false).optional(),
  include_raw_content: z.boolean().default(false).optional()
});

const server = new Server(
  {
    name: "tavily-pool-mcp",
    version: "0.1.0"
  },
  {
    capabilities: {
      tools: {}
    }
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "tavily_search",
        description:
          "Search the web using Tavily. This MCP rotates across multiple API keys.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search query" },
            max_results: { type: "integer", minimum: 1, maximum: 20, default: 5 },
            search_depth: {
              type: "string",
              enum: ["basic", "advanced"],
              default: "basic"
            },
            include_answer: { type: "boolean", default: false },
            include_raw_content: { type: "boolean", default: false }
          },
          required: ["query"]
        }
      }
    ]
  };
});

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name !== "tavily_search") {
    throw new Error(`Unknown tool: ${req.params.name}`);
  }

  const args = SearchArgs.parse(req.params.arguments ?? {});
  const result = await tavilySearch(args);
  return {
    content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
  };
});

const transport = new StdioServerTransport();
await server.connect(transport);
