import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  buildHandoffSummary,
  collectContextSnapshot,
  saveSettings,
} from './telemetry.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URI = 'ui://context-monitor/app.html';
const RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app';

function getArgValue(prefix: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

const dataDir =
  getArgValue('--data_dir=') ||
  process.env.PLUGIN_DATA ||
  path.resolve(__dirname, '..', '.data');

function loadAppHtml(): string {
  const overridePath = process.env.CONTEXT_MONITOR_APP_HTML;
  const htmlPath = overridePath || path.join(__dirname, 'app.html');
  return fs.readFileSync(htmlPath, 'utf8');
}

function formatK(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

const server = new McpServer({
  name: 'context-monitor',
  version: '1.0.0',
});

server.registerResource(
  'Context Monitor UI',
  APP_URI,
  {
    mimeType: RESOURCE_MIME_TYPE,
    description: 'Interactive Antigravity Context, Connectors & Quota side panel',
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: loadAppHtml(),
      },
    ],
  })
);

server.registerTool(
  'open_context_monitor',
  {
    title: 'Context',
    description:
      'Open the live Context Monitor panel showing token breakdown, MCP connectors, cache hit rate, rolling 5h/weekly usage, and optimization tips.',
    inputSchema: {
      conversationId: z.string().optional().describe('Optional conversation UUID to inspect'),
      workspacePath: z.string().optional().describe('Optional workspace root path'),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Context' },
          { type: 'global', title: 'Context Monitor' },
        ],
      },
    },
  },
  async (args) => {
    const snapshot = await collectContextSnapshot(dataDir, {
      conversationId: args?.conversationId,
      workspacePath: args?.workspacePath,
    });
    const c = snapshot.context;
    const summaryText = [
      `Context Monitor: ${c.usedPct}% used (${formatK(c.usedTokens)} / ${formatK(c.limitTokens)})`,
      `Cache Hit: ${c.cacheHitPct}% | MCP Tools: ${c.mcpToolsCount} (${formatK(c.mcpDeferredTokens)} deferred) | Memory files: ${c.memoryFilesCount}`,
      `5h Rolling: ${snapshot.quota.fiveHour.remainingPct}% left (${formatK(snapshot.quota.fiveHour.usedWeightedTokens)} weighted) | Weekly: ${snapshot.quota.weekly.remainingPct}% left`,
    ].join('\n');

    return {
      content: [{ type: 'text', text: summaryText }],
      structuredContent: snapshot as unknown as Record<string, unknown>,
    };
  }
);

server.registerTool(
  'get_context_snapshot',
  {
    title: 'Get Context Snapshot',
    description:
      'Fetch fresh token breakdown, prompt cache hit rate, MCP tool footprint, memory/rule files, and 5h/7d local usage telemetry.',
    inputSchema: {
      conversationId: z.string().optional().describe('Optional conversation UUID to inspect'),
      workspacePath: z.string().optional().describe('Optional workspace root path'),
      forceRefresh: z.boolean().optional().describe('Bypass short-lived static inventory cache'),
    },
    _meta: {
      ui: {
        visibility: ['app', 'model'],
      },
    },
  },
  async (args) => {
    const snapshot = await collectContextSnapshot(dataDir, {
      conversationId: args?.conversationId,
      workspacePath: args?.workspacePath,
      forceRefresh: Boolean(args?.forceRefresh),
    });
    const c = snapshot.context;
    const lines = [
      `Context: ${c.usedPct}% used (${formatK(c.usedTokens)} / ${formatK(c.limitTokens)}), Cache hit: ${c.cacheHitPct}%`,
      ...c.breakdown.map((b) => `- ${b.label}: ${formatK(b.tokens)} (${b.pct}%)`),
      `- MCP tools (deferred): ${formatK(c.mcpDeferredTokens)} across ${c.mcpToolsCount} tools`,
      `Top tip: ${snapshot.tips[0]?.titleEn || 'Healthy'} — ${snapshot.tips[0]?.detailEn || ''}`,
    ];
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: snapshot as unknown as Record<string, unknown>,
    };
  }
);

server.registerTool(
  'save_monitor_settings',
  {
    title: 'Save Monitor Settings',
    description: 'Persist Context Monitor plan budget, context window limit, alert threshold, and language.',
    inputSchema: {
      planPreset: z.enum(['google_ai_pro', 'google_ai_ultra', 'free', 'custom']).optional(),
      contextWindowTokens: z.number().int().positive().optional(),
      fiveHourBudgetTokens: z.number().int().positive().optional(),
      weeklyBudgetTokens: z.number().int().positive().optional(),
      alertThresholdPct: z.number().int().min(0).max(99).optional(),
      language: z.enum(['vi', 'en']).optional(),
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  async (args) => {
    const updated = saveSettings(dataDir, args || {});
    const snapshot = await collectContextSnapshot(dataDir);
    return {
      content: [{ type: 'text', text: `Saved settings (${updated.planPreset}, ${updated.language})` }],
      structuredContent: snapshot as unknown as Record<string, unknown>,
    };
  }
);

server.registerTool(
  'build_handoff_prompt',
  {
    title: 'Build Compact Handoff Prompt',
    description:
      'Generate a concise handoff prompt from a conversation so the user can continue in a fresh low-token session.',
    inputSchema: {
      conversationId: z.string().optional().describe('Conversation UUID to summarize'),
    },
    _meta: {
      ui: {
        visibility: ['app', 'model'],
      },
    },
  },
  async (args) => {
    const prompt = buildHandoffSummary(dataDir, args?.conversationId);
    return {
      content: [{ type: 'text', text: prompt }],
      structuredContent: { handoffPrompt: prompt },
    };
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('context-monitor MCP server error:', err);
  process.exit(1);
});
