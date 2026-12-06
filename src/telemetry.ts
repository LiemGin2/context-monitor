import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export interface MonitorSettings {
  planPreset: 'google_ai_pro' | 'google_ai_ultra' | 'free' | 'custom';
  contextWindowTokens: number;
  fiveHourBudgetTokens: number;
  weeklyBudgetTokens: number;
  alertThresholdPct: number;
  language: 'vi' | 'en';
}

export const PLAN_PRESETS: Record<
  Exclude<MonitorSettings['planPreset'], 'custom'>,
  { label: string; fiveHourBudgetTokens: number; weeklyBudgetTokens: number }
> = {
  google_ai_pro: {
    label: 'Google AI Pro',
    fiveHourBudgetTokens: 2_500_000,
    weeklyBudgetTokens: 18_000_000,
  },
  google_ai_ultra: {
    label: 'Google AI Ultra',
    fiveHourBudgetTokens: 10_000_000,
    weeklyBudgetTokens: 75_000_000,
  },
  free: {
    label: 'Free Tier',
    fiveHourBudgetTokens: 500_000,
    weeklyBudgetTokens: 3_000_000,
  },
};

export const DEFAULT_SETTINGS: MonitorSettings = {
  planPreset: 'google_ai_pro',
  contextWindowTokens: 1_000_000,
  fiveHourBudgetTokens: PLAN_PRESETS.google_ai_pro.fiveHourBudgetTokens,
  weeklyBudgetTokens: PLAN_PRESETS.google_ai_pro.weeklyBudgetTokens,
  alertThresholdPct: 75,
  language: 'vi',
};

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 3.7));
}

function getGeminiRoot(): string {
  return path.join(os.homedir(), '.gemini');
}

// --- In-memory caches for sub-10ms realtime polling ---
const transcriptCache = new Map<string, { mtimeMs: number; size: number; data: ConversationTelemetry }>();
let staticCache: {
  key: string;
  expiresAt: number;
  plugins: PluginSummary[];
  skills: SkillItem[];
  memoryFiles: MemoryFileItem[];
  mcp: ReturnType<typeof collectMcpData>;
} | null = null;

let lsTitleCache = new Map<string, { title: string; runState?: string }>();
let lsLastFetchAt = 0;
let lsFetchInFlight = false;

export function loadSettings(dataDir: string): MonitorSettings {
  try {
    const file = path.join(dataDir, 'settings.json');
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { ...DEFAULT_SETTINGS, ...parsed };
    }
  } catch {
    // ignore corrupt settings
  }
  return { ...DEFAULT_SETTINGS };
}

export function saveSettings(dataDir: string, patch: Partial<MonitorSettings>): MonitorSettings {
  const current = loadSettings(dataDir);
  const next: MonitorSettings = { ...current, ...patch };
  if (patch.planPreset && patch.planPreset !== 'custom' && !patch.fiveHourBudgetTokens && !patch.weeklyBudgetTokens) {
    const preset = PLAN_PRESETS[patch.planPreset];
    next.fiveHourBudgetTokens = preset.fiveHourBudgetTokens;
    next.weeklyBudgetTokens = preset.weeklyBudgetTokens;
  }
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function readJsonSafe<T = any>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function getDisabledPluginsMap(): Record<string, boolean> {
  const result: Record<string, boolean> = {};
  const geminiRoot = getGeminiRoot();
  const cfg = readJsonSafe<{ plugins?: Record<string, { enabled?: boolean }> }>(
    path.join(geminiRoot, 'config', 'config.json')
  );
  if (cfg?.plugins) {
    for (const [dir, val] of Object.entries(cfg.plugins)) {
      if (val && typeof val.enabled === 'boolean') {
        result[dir] = !val.enabled;
      }
    }
  }
  return result;
}

export interface PluginSummary {
  dir: string;
  name: string;
  displayName: string;
  disabled: boolean;
  isBuiltin: boolean;
  rootPath: string;
  mcpServers: Record<string, any>;
}

function discoverPlugins(): PluginSummary[] {
  const geminiRoot = getGeminiRoot();
  const disabledOverrides = getDisabledPluginsMap();
  const plugins: PluginSummary[] = [];
  const roots = [
    { dir: path.join(geminiRoot, 'config', 'plugins'), isBuiltin: false },
    { dir: path.join(geminiRoot, 'antigravity', 'builtin', 'plugins'), isBuiltin: true },
  ];

  for (const root of roots) {
    if (!fs.existsSync(root.dir)) continue;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const pRoot = path.join(root.dir, ent.name);
      const manifest = readJsonSafe<any>(path.join(pRoot, 'plugin.json'));
      if (!manifest) continue;
      const mcpCfg = readJsonSafe<{ mcpServers?: Record<string, any> }>(path.join(pRoot, 'mcp_config.json'));
      const manifestDisabled = Boolean(manifest.disabled);
      const disabled = ent.name in disabledOverrides ? disabledOverrides[ent.name] : manifestDisabled;
      plugins.push({
        dir: ent.name,
        name: manifest.name || ent.name,
        displayName: manifest.displayName || manifest.name || ent.name,
        disabled,
        isBuiltin: root.isBuiltin,
        rootPath: pRoot,
        mcpServers: mcpCfg?.mcpServers || {},
      });
    }
  }
  return plugins;
}

export interface SkillItem {
  name: string;
  description: string;
  source: string;
  path: string;
  metadataTokens: number;
  fullTokens: number;
  activatedInSession: boolean;
}

function parseSkillFrontmatter(content: string, fallbackName: string): { name: string; description: string } {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return { name: fallbackName, description: '' };
  const fm = m[1];
  const nameMatch = fm.match(/^name:\s*["']?(.+?)["']?\s*$/m);
  let desc = '';
  const descMatch = fm.match(/^description:\s*["']?(.+?)["']?\s*$/m);
  if (descMatch && !descMatch[1].startsWith('>-') && !descMatch[1].startsWith('|')) {
    desc = descMatch[1];
  } else {
    const blockMatch = fm.match(/^description:\s*(?:>-|\|)\s*\r?\n((?:\s+.*\r?\n?)*)/m);
    if (blockMatch) {
      desc = blockMatch[1].replace(/\r?\n\s+/g, ' ').trim();
    }
  }
  return {
    name: nameMatch ? nameMatch[1].trim() : fallbackName,
    description: desc.trim(),
  };
}

function collectSkillsRaw(plugins: PluginSummary[], workspacePaths: string[]): Omit<SkillItem, 'activatedInSession'>[] {
  const geminiRoot = getGeminiRoot();
  const searchDirs: Array<{ dir: string; source: string }> = [];

  for (const ws of workspacePaths) {
    for (const sub of ['.agents/skills', '.agent/skills']) {
      searchDirs.push({ dir: path.join(ws, sub), source: 'Workspace' });
    }
  }
  searchDirs.push({ dir: path.join(geminiRoot, 'config', 'skills'), source: 'Global' });
  for (const p of plugins) {
    if (p.disabled) continue;
    searchDirs.push({ dir: path.join(p.rootPath, 'skills'), source: `Plugin:${p.displayName}` });
  }
  searchDirs.push({ dir: path.join(geminiRoot, 'antigravity', 'builtin', 'skills'), source: 'Built-in' });

  const seenNames = new Set<string>();
  const skills: Omit<SkillItem, 'activatedInSession'>[] = [];

  for (const loc of searchDirs) {
    if (!fs.existsSync(loc.dir)) continue;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(loc.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const skillFile = path.join(loc.dir, ent.name, 'SKILL.md');
      if (!fs.existsSync(skillFile)) continue;
      try {
        const content = fs.readFileSync(skillFile, 'utf8');
        const { name, description } = parseSkillFrontmatter(content, ent.name);
        if (seenNames.has(name)) continue;
        seenNames.add(name);
        const metaLine = `- ${name} (${skillFile}): ${description}`;
        skills.push({
          name,
          description,
          source: loc.source,
          path: skillFile,
          metadataTokens: estimateTokens(metaLine),
          fullTokens: estimateTokens(content),
        });
      } catch {
        // skip unreadable skill
      }
    }
  }
  return skills;
}

export interface MemoryFileItem {
  name: string;
  scope: string;
  path: string;
  bytes: number;
  tokens: number;
}

function collectMemoryFiles(plugins: PluginSummary[], workspacePaths: string[]): MemoryFileItem[] {
  const geminiRoot = getGeminiRoot();
  const candidates: Array<{ filePath: string; scope: string }> = [];

  for (const ws of workspacePaths) {
    candidates.push({ filePath: path.join(ws, 'GEMINI.md'), scope: 'Workspace' });
    candidates.push({ filePath: path.join(ws, 'AGENTS.md'), scope: 'Workspace' });
    for (const rdir of [path.join(ws, '.agents', 'rules'), path.join(ws, '.agent', 'rules')]) {
      if (fs.existsSync(rdir)) {
        try {
          for (const f of fs.readdirSync(rdir)) {
            if (f.endsWith('.md')) candidates.push({ filePath: path.join(rdir, f), scope: 'Workspace Rule' });
          }
        } catch {}
      }
    }
  }

  candidates.push({ filePath: path.join(geminiRoot, 'GEMINI.md'), scope: 'Global' });
  candidates.push({ filePath: path.join(geminiRoot, 'AGENTS.md'), scope: 'Global' });
  const globalRulesDir = path.join(geminiRoot, 'config', 'rules');
  if (fs.existsSync(globalRulesDir)) {
    try {
      for (const f of fs.readdirSync(globalRulesDir)) {
        if (f.endsWith('.md')) candidates.push({ filePath: path.join(globalRulesDir, f), scope: 'Global Rule' });
      }
    } catch {}
  }

  for (const p of plugins) {
    if (p.disabled) continue;
    const pRulesDir = path.join(p.rootPath, 'rules');
    if (fs.existsSync(pRulesDir)) {
      try {
        for (const f of fs.readdirSync(pRulesDir)) {
          if (f.endsWith('.md')) {
            candidates.push({ filePath: path.join(pRulesDir, f), scope: `Plugin:${p.displayName}` });
          }
        }
      } catch {}
    }
  }

  const seen = new Set<string>();
  const items: MemoryFileItem[] = [];
  for (const c of candidates) {
    const norm = path.normalize(c.filePath).toLowerCase();
    if (seen.has(norm) || !fs.existsSync(c.filePath)) continue;
    seen.add(norm);
    try {
      const content = fs.readFileSync(c.filePath, 'utf8');
      items.push({
        name: path.basename(c.filePath),
        scope: c.scope,
        path: c.filePath,
        bytes: Buffer.byteLength(content, 'utf8'),
        tokens: estimateTokens(content),
      });
    } catch {}
  }
  return items;
}

export interface McpToolItem {
  name: string;
  server: string;
  deferredTokens: number;
  activeTokens: number;
}

export interface ConnectorItem {
  id: string;
  displayName: string;
  source: string;
  status: 'Connected' | 'Configured';
  toolCount: number;
  instructionsTokens: number;
  deferredTokens: number;
  activeTokens: number;
  tools: McpToolItem[];
}

function prettifyServerName(id: string): string {
  const parts = id.split('_');
  let raw = id;
  if (parts.length === 2) {
    const [a, b] = parts;
    if (a === b || a.endsWith(`-${b}`)) {
      raw = a;
    } else if (b.startsWith(`${a.split('-').pop()}-`)) {
      raw = `${a.replace(new RegExp(`-${a.split('-').pop()}$`), '')} ${b}`;
    } else {
      raw = `${a} (${b})`;
    }
  }
  return raw
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function collectMcpData(plugins: PluginSummary[]): {
  connectors: ConnectorItem[];
  totalTools: number;
  totalActiveTokens: number;
  totalDeferredTokens: number;
  totalInstructionsTokens: number;
} {
  const geminiRoot = getGeminiRoot();
  const configured = new Map<string, { source: string }>();

  const userMcp = readJsonSafe<{ mcpServers?: Record<string, any> }>(path.join(geminiRoot, 'config', 'mcp_config.json'));
  if (userMcp?.mcpServers) {
    for (const key of Object.keys(userMcp.mcpServers)) {
      configured.set(key, { source: 'User' });
    }
  }
  for (const p of plugins) {
    if (p.disabled) continue;
    for (const key of Object.keys(p.mcpServers)) {
      const namespaced = `${p.name}_${key}`;
      configured.set(namespaced, { source: `Plugin:${p.displayName}` });
    }
  }

  const mcpCacheDir = path.join(geminiRoot, 'antigravity', 'mcp');
  const discoveredDirs = new Set<string>();
  if (fs.existsSync(mcpCacheDir)) {
    try {
      for (const ent of fs.readdirSync(mcpCacheDir, { withFileTypes: true })) {
        if (ent.isDirectory()) discoveredDirs.add(ent.name);
      }
    } catch {}
  }

  const allIds = new Set<string>([...configured.keys(), ...discoveredDirs]);
  const connectors: ConnectorItem[] = [];

  for (const id of allIds) {
    const dirPath = path.join(mcpCacheDir, id);
    const hasDir = fs.existsSync(dirPath);
    let instructionsTokens = 0;
    const tools: McpToolItem[] = [];

    if (hasDir) {
      const instrFile = path.join(dirPath, 'instructions.md');
      if (fs.existsSync(instrFile)) {
        try {
          instructionsTokens = estimateTokens(fs.readFileSync(instrFile, 'utf8'));
        } catch {}
      }
      try {
        for (const f of fs.readdirSync(dirPath)) {
          if (!f.endsWith('.json')) continue;
          const full = path.join(dirPath, f);
          const raw = fs.readFileSync(full, 'utf8');
          const deferredTokens = estimateTokens(raw);
          const toolName = f.replace(/\.json$/, '');
          tools.push({
            name: toolName,
            server: id,
            deferredTokens,
            activeTokens: 28,
          });
        }
      } catch {}
    }

    const activeTokens = tools.reduce((s, t) => s + t.activeTokens, 0);
    const deferredTokens = tools.reduce((s, t) => s + t.deferredTokens, 0);
    connectors.push({
      id,
      displayName: prettifyServerName(id),
      source: configured.get(id)?.source || 'MCP Cache',
      status: hasDir ? 'Connected' : 'Configured',
      toolCount: tools.length,
      instructionsTokens,
      deferredTokens,
      activeTokens,
      tools: tools.sort((a, b) => b.deferredTokens - a.deferredTokens),
    });
  }

  connectors.sort((a, b) => b.toolCount - a.toolCount || a.displayName.localeCompare(b.displayName));

  return {
    connectors,
    totalTools: connectors.reduce((s, c) => s + c.toolCount, 0),
    totalActiveTokens: connectors.reduce((s, c) => s + c.activeTokens, 0),
    totalDeferredTokens: connectors.reduce((s, c) => s + c.deferredTokens, 0),
    totalInstructionsTokens: connectors.reduce((s, c) => s + c.instructionsTokens, 0),
  };
}

function getStaticInventory(workspacePaths: string[], forceRefresh: boolean) {
  const key = workspacePaths.join('|');
  const now = Date.now();
  if (!forceRefresh && staticCache && staticCache.key === key && now < staticCache.expiresAt) {
    return staticCache;
  }
  const plugins = discoverPlugins();
  const rawSkills = collectSkillsRaw(plugins, workspacePaths);
  const skills: SkillItem[] = rawSkills.map((s) => ({ ...s, activatedInSession: false }));
  const memoryFiles = collectMemoryFiles(plugins, workspacePaths);
  const mcp = collectMcpData(plugins);
  staticCache = {
    key,
    expiresAt: now + 15_000,
    plugins,
    skills,
    memoryFiles,
    mcp,
  };
  return staticCache;
}

export interface TurnPoint {
  stepIndex: number;
  model: string;
  createdAt: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  promptTotal: number;
}

export interface HeavyStep {
  stepIndex: number;
  type: string;
  preview: string;
  tokens: number;
}

export interface ConversationTelemetry {
  id: string;
  title: string;
  updatedAt: string;
  model: string;
  stepsCount: number;
  turnCount: number;
  lastPromptTokens: number;
  lastInputTokens: number;
  lastCacheReadTokens: number;
  lastOutputTokens: number;
  totalInputSum: number;
  totalCacheReadSum: number;
  totalOutputSum: number;
  cacheHitPct: number;
  activatedSkillPaths: string[];
  heavySteps: HeavyStep[];
  turns: TurnPoint[];
  transcriptPath: string;
}

function extractUserTitle(raw: string): string {
  if (!raw) return 'Untitled conversation';
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  const clean = (match ? match[1] : raw).replace(/\s+/g, ' ').trim();
  if (!clean) return 'Untitled conversation';
  return clean.length > 52 ? clean.slice(0, 49) + '...' : clean;
}

function parseTranscriptCached(convId: string, transcriptPath: string, titleOverride?: string): ConversationTelemetry | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(transcriptPath);
  } catch {
    return null;
  }

  const cached = transcriptCache.get(transcriptPath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    if (titleOverride && cached.data.title !== titleOverride) {
      return { ...cached.data, title: titleOverride };
    }
    return cached.data;
  }

  let content = '';
  try {
    content = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return null;
  }
  const lines = content.split(/\r?\n/).filter(Boolean);
  let title = '';
  let updatedAt = '';
  let model = '';
  let totalInputSum = 0;
  let totalCacheReadSum = 0;
  let totalOutputSum = 0;
  const turns: TurnPoint[] = [];
  const heavySteps: HeavyStep[] = [];
  const activatedPaths = new Set<string>();

  for (const line of lines) {
    let step: any;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    if (step.created_at) updatedAt = step.created_at;

    if (step.type === 'USER_INPUT') {
      const txt = typeof step.content === 'string' ? step.content : '';
      if (!title) title = extractUserTitle(txt);
      const tks = estimateTokens(txt);
      if (tks >= 400) {
        heavySteps.push({
          stepIndex: step.step_index ?? 0,
          type: 'USER_INPUT',
          preview: extractUserTitle(txt),
          tokens: tks,
        });
      }
    }

    if (step.type === 'PLANNER_RESPONSE') {
      const inp = Number(step.input_tokens || 0);
      const cache = Number(step.cache_read_tokens || 0);
      const out = Number(step.output_tokens || 0);
      if (step.model) model = step.model;
      totalInputSum += inp;
      totalCacheReadSum += cache;
      totalOutputSum += out;
      turns.push({
        stepIndex: step.step_index ?? 0,
        model: step.model || model || 'unknown',
        createdAt: step.created_at || '',
        inputTokens: inp,
        cacheReadTokens: cache,
        outputTokens: out,
        promptTotal: inp + cache,
      });

      if (Array.isArray(step.tool_calls)) {
        for (const tc of step.tool_calls) {
          if (tc?.name === 'read_file' && tc?.args?.Path) {
            const rawPath = String(tc.args.Path).replace(/^"|"$/g, '').replace(/\\\\/g, '\\');
            if (rawPath.toLowerCase().endsWith('skill.md')) {
              activatedPaths.add(path.normalize(rawPath).toLowerCase());
            }
          }
        }
      }
    }

    if (step.type === 'GENERIC' && typeof step.content === 'string') {
      const tks = estimateTokens(step.content);
      if (tks >= 1000) {
        const firstLine = step.content.split(/\r?\n/).find((l: string) => l.trim()) || 'Tool output';
        heavySteps.push({
          stepIndex: step.step_index ?? 0,
          type: 'TOOL_OUTPUT',
          preview: firstLine.slice(0, 72),
          tokens: tks,
        });
      }
    }
  }

  if (!updatedAt) {
    updatedAt = stat.mtime.toISOString();
  }

  const last = turns[turns.length - 1];
  const totalInAll = totalInputSum + totalCacheReadSum;
  const cacheHitPct = totalInAll > 0 ? Math.round((totalCacheReadSum / totalInAll) * 1000) / 10 : 0;

  const parsed: ConversationTelemetry = {
    id: convId,
    title: title || `Chat ${convId.slice(0, 8)}`,
    updatedAt,
    model: model || 'auto',
    stepsCount: lines.length,
    turnCount: turns.length,
    lastPromptTokens: last ? last.promptTotal : 0,
    lastInputTokens: last ? last.inputTokens : 0,
    lastCacheReadTokens: last ? last.cacheReadTokens : 0,
    lastOutputTokens: last ? last.outputTokens : 0,
    totalInputSum,
    totalCacheReadSum,
    totalOutputSum,
    cacheHitPct,
    activatedSkillPaths: Array.from(activatedPaths),
    heavySteps: heavySteps.sort((a, b) => b.tokens - a.tokens).slice(0, 8),
    turns,
    transcriptPath,
  };

  transcriptCache.set(transcriptPath, { mtimeMs: stat.mtimeMs, size: stat.size, data: parsed });

  if (titleOverride) {
    return { ...parsed, title: titleOverride };
  }
  return parsed;
}

// Non-blocking background sync of LS conversation titles (never blocks UI render)
function triggerBackgroundLsSync() {
  const now = Date.now();
  if (lsFetchInFlight || now - lsLastFetchAt < 30_000) return;
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) return;

  lsFetchInFlight = true;
  lsLastFetchAt = now;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);

  fetch(`http://${addr}/product.v1.ConversationService/ListConversations`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrf,
    },
    body: JSON.stringify({ pageSize: 30, includeArchived: false }),
    signal: controller.signal,
  })
    .then(async (res) => {
      if (!res.ok) return;
      const data = (await res.json()) as { conversations?: any[] };
      const next = new Map<string, { title: string; runState?: string }>();
      for (const c of data.conversations || []) {
        const title = c.annotations?.title || c.state?.summary || '';
        if (title || c.state?.runState) {
          next.set(c.id, { title, runState: c.state?.runState });
        }
      }
      if (next.size > 0) lsTitleCache = next;
    })
    .catch(() => {
      // ignore background error; local disk titles remain active
    })
    .finally(() => {
      clearTimeout(timer);
      lsFetchInFlight = false;
    });
}

function discoverConversations(): ConversationTelemetry[] {
  const geminiRoot = getGeminiRoot();
  const brainRoots = [
    path.join(geminiRoot, 'antigravity', 'brain'),
    path.join(geminiRoot, 'antigravity-cli', 'brain'),
  ];
  const results: ConversationTelemetry[] = [];
  const seen = new Set<string>();

  for (const bRoot of brainRoots) {
    if (!fs.existsSync(bRoot)) continue;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(bRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || seen.has(ent.name)) continue;
      const tPath = path.join(bRoot, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
      const lsMeta = lsTitleCache.get(ent.name);
      const parsed = parseTranscriptCached(ent.name, tPath, lsMeta?.title || undefined);
      if (parsed) {
        seen.add(ent.name);
        results.push(parsed);
      }
    }
  }

  results.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  return results;
}

function formatDurationMs(ms: number): string {
  if (ms <= 0) return '0m';
  const totalMin = Math.floor(ms / 60_000);
  const days = Math.floor(totalMin / (60 * 24));
  const hours = Math.floor((totalMin % (60 * 24)) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

export interface AdvisorTip {
  severity: 'good' | 'info' | 'warn' | 'critical';
  titleVi: string;
  detailVi: string;
  titleEn: string;
  detailEn: string;
}

export interface ContextSnapshot {
  generatedAt: string;
  revisionKey: string;
  settings: MonitorSettings;
  activeConversationId: string | null;
  activeModel: string;
  activeTurnCount: number;
  activeStepsCount: number;
  conversations: Array<{
    id: string;
    title: string;
    model: string;
    updatedAt: string;
    usedTokens: number;
    turnCount: number;
  }>;
  context: {
    limitTokens: number;
    usedTokens: number;
    usedPct: number;
    freeTokens: number;
    freePct: number;
    isEstimatedTotal: boolean;
    breakdown: Array<{
      key: 'messages' | 'skills' | 'mcp_tools' | 'memory_files' | 'mcp_instructions';
      label: string;
      color: string;
      tokens: number;
      pct: number;
    }>;
    mcpDeferredTokens: number;
    mcpToolsCount: number;
    memoryFilesCount: number;
    skillsCount: number;
    skillsActivatedCount: number;
    cacheHitPct: number;
    lastTurn: {
      inputTokens: number;
      cacheReadTokens: number;
      outputTokens: number;
    };
    heavySteps: HeavyStep[];
  };
  details: {
    connectors: ConnectorItem[];
    memoryFiles: MemoryFileItem[];
    skills: SkillItem[];
  };
  quota: {
    planLabel: string;
    isLocalTelemetry: true;
    fiveHour: {
      usedWeightedTokens: number;
      rawInputTokens: number;
      rawCacheReadTokens: number;
      rawOutputTokens: number;
      budgetTokens: number;
      remainingPct: number;
      usedPct: number;
      resetIn: string;
      turnsCount: number;
    };
    weekly: {
      usedWeightedTokens: number;
      rawInputTokens: number;
      rawCacheReadTokens: number;
      rawOutputTokens: number;
      budgetTokens: number;
      remainingPct: number;
      usedPct: number;
      resetIn: string;
      turnsCount: number;
    };
  };
  tips: AdvisorTip[];
}

export async function collectContextSnapshot(
  dataDir: string,
  options?: { conversationId?: string; workspacePath?: string; forceRefresh?: boolean }
): Promise<ContextSnapshot> {
  // Trigger background LS title sync without blocking this response
  triggerBackgroundLsSync();

  const settings = loadSettings(dataDir);
  const conversations = discoverConversations();

  const targetId =
    options?.conversationId ||
    process.env.ANTIGRAVITY_CONVERSATION_ID ||
    conversations[0]?.id ||
    null;

  const activeConv = conversations.find((c) => c.id === targetId) || conversations[0] || null;
  const activatedSet = new Set<string>(activeConv?.activatedSkillPaths || []);

  const workspacePaths: string[] = [];
  if (options?.workspacePath && fs.existsSync(options.workspacePath)) {
    workspacePaths.push(options.workspacePath);
  } else if (process.cwd() && fs.existsSync(process.cwd())) {
    workspacePaths.push(process.cwd());
  }

  const staticInv = getStaticInventory(workspacePaths, Boolean(options?.forceRefresh));
  const skills: SkillItem[] = staticInv.skills.map((s) => ({
    ...s,
    activatedInSession: activatedSet.has(path.normalize(s.path).toLowerCase()),
  }));
  const memoryFiles = staticInv.memoryFiles;
  const mcp = staticInv.mcp;

  const skillsTokens = skills.reduce(
    (s, sk) => s + sk.metadataTokens + (sk.activatedInSession ? sk.fullTokens : 0),
    0
  );
  const memoryTokens = memoryFiles.reduce((s, m) => s + m.tokens, 0);
  const mcpToolsTokens = mcp.totalActiveTokens;
  const mcpInstructionsTokens = mcp.totalInstructionsTokens;
  const staticOverhead = skillsTokens + memoryTokens + mcpToolsTokens + mcpInstructionsTokens;

  const limitTokens = settings.contextWindowTokens || 1_000_000;
  let usedTokens = 0;
  let messagesTokens = 0;
  let isEstimatedTotal = false;

  if (activeConv && activeConv.lastPromptTokens > 0) {
    usedTokens = activeConv.lastPromptTokens + activeConv.lastOutputTokens;
    messagesTokens = Math.max(0, usedTokens - staticOverhead);
  } else {
    isEstimatedTotal = true;
    messagesTokens = 0;
    usedTokens = staticOverhead;
  }

  const freeTokens = Math.max(0, limitTokens - usedTokens);
  const pct = (n: number) => Math.round((n / limitTokens) * 1000) / 10;

  const breakdown = [
    { key: 'messages' as const, label: 'Messages', color: '#2563EB', tokens: messagesTokens, pct: pct(messagesTokens) },
    { key: 'skills' as const, label: 'Skills', color: '#F97316', tokens: skillsTokens, pct: pct(skillsTokens) },
    { key: 'mcp_tools' as const, label: 'MCP tools', color: '#EAB308', tokens: mcpToolsTokens, pct: pct(mcpToolsTokens) },
    { key: 'memory_files' as const, label: 'Memory files', color: '#4B5563', tokens: memoryTokens, pct: pct(memoryTokens) },
    {
      key: 'mcp_instructions' as const,
      label: 'MCP server instructions',
      color: '#9CA3AF',
      tokens: mcpInstructionsTokens,
      pct: pct(mcpInstructionsTokens),
    },
  ];

  // Quota aggregation (5h & 7d rolling windows across all local transcripts)
  const now = Date.now();
  const fiveHoursAgo = now - 5 * 3600_000;
  const sevenDaysAgo = now - 7 * 24 * 3600_000;

  let h5RawIn = 0, h5Cache = 0, h5Out = 0, h5Turns = 0, h5Oldest = now;
  let w7RawIn = 0, w7Cache = 0, w7Out = 0, w7Turns = 0, w7Oldest = now;

  for (const conv of conversations) {
    for (const t of conv.turns) {
      const ts = Date.parse(t.createdAt);
      if (Number.isNaN(ts)) continue;
      if (ts >= sevenDaysAgo) {
        w7RawIn += t.inputTokens;
        w7Cache += t.cacheReadTokens;
        w7Out += t.outputTokens;
        w7Turns++;
        if (ts < w7Oldest) w7Oldest = ts;
      }
      if (ts >= fiveHoursAgo) {
        h5RawIn += t.inputTokens;
        h5Cache += t.cacheReadTokens;
        h5Out += t.outputTokens;
        h5Turns++;
        if (ts < h5Oldest) h5Oldest = ts;
      }
    }
  }

  const h5Weighted = Math.round(h5RawIn + h5Out + h5Cache * 0.1);
  const w7Weighted = Math.round(w7RawIn + w7Out + w7Cache * 0.1);
  const h5Budget = settings.fiveHourBudgetTokens || DEFAULT_SETTINGS.fiveHourBudgetTokens;
  const w7Budget = settings.weeklyBudgetTokens || DEFAULT_SETTINGS.weeklyBudgetTokens;

  const h5UsedPct = Math.min(100, Math.round((h5Weighted / h5Budget) * 100));
  const w7UsedPct = Math.min(100, Math.round((w7Weighted / w7Budget) * 100));

  const tips: AdvisorTip[] = [];
  const usedPct = Math.min(100, pct(usedTokens));

  if (usedPct >= 80) {
    tips.push({
      severity: 'critical',
      titleVi: 'Ngữ cảnh sắp đầy (' + usedPct + '%)',
      detailVi: 'Hãy dùng /compact hoặc bấm "Tạo Handoff gọn" để mở phiên chat mới, tránh giảm độ chính xác và tốn quota.',
      titleEn: 'Context nearly full (' + usedPct + '%)',
      detailEn: 'Run /compact or generate a handoff summary to start a fresh low-token session.',
    });
  } else if (usedPct >= 60) {
    tips.push({
      severity: 'warn',
      titleVi: 'Ngữ cảnh đang tăng cao (' + usedPct + '%)',
      detailVi: 'Mỗi lượt gửi tiếp theo đều nhân lại toàn bộ lịch sử. Cân nhắc nén ngữ cảnh sau khi xong bước hiện tại.',
      titleEn: 'Context growing (' + usedPct + '%)',
      detailEn: 'Subsequent turns re-send existing history. Consider compacting after this milestone.',
    });
  } else {
    tips.push({
      severity: 'good',
      titleVi: 'Ngữ cảnh gọn nhẹ (' + usedPct + '%)',
      detailVi: 'Tỷ lệ trống ' + Math.max(0, 100 - usedPct).toFixed(1) + '% giúp model suy luận nhanh và tiết kiệm.',
      titleEn: 'Healthy context headroom (' + usedPct + '%)',
      detailEn: Math.max(0, 100 - usedPct).toFixed(1) + '% free space keeps reasoning sharp and economical.',
    });
  }

  if (activeConv && activeConv.turnCount >= 3) {
    if (activeConv.cacheHitPct >= 60) {
      tips.push({
        severity: 'good',
        titleVi: `Cache hiệu quả cao (${activeConv.cacheHitPct}%)`,
        detailVi: 'Prompt caching đang giúp giảm đáng kể chi phí token lặp lại giữa các bước.',
        titleEn: `Strong cache hit rate (${activeConv.cacheHitPct}%)`,
        detailEn: 'Prompt caching is saving substantial input tokens across turns.',
      });
    } else if (activeConv.cacheHitPct < 35) {
      tips.push({
        severity: 'warn',
        titleVi: `Cache hit thấp (${activeConv.cacheHitPct}%)`,
        detailVi: 'Tránh sửa file rule/MCP config giữa chừng để giữ nguyên prefix cache.',
        titleEn: `Low cache hit rate (${activeConv.cacheHitPct}%)`,
        detailEn: 'Avoid changing rules or MCP configs mid-session to preserve prompt prefix caching.',
      });
    }
  }

  if (mcpInstructionsTokens > 3500) {
    const heaviest = [...mcp.connectors].sort((a, b) => b.instructionsTokens - a.instructionsTokens)[0];
    tips.push({
      severity: 'info',
      titleVi: `MCP instructions chiếm ~${(mcpInstructionsTokens / 1000).toFixed(1)}K tokens`,
      detailVi: heaviest
        ? `"${heaviest.displayName}" đang tốn nhiều nhất (${heaviest.instructionsTokens} tokens). Tắt plugin không dùng khi không cần.`
        : 'Hãy tắt tạm các plugin MCP chưa dùng đến trong phiên này.',
      titleEn: `MCP instructions use ~${(mcpInstructionsTokens / 1000).toFixed(1)}K tokens`,
      detailEn: heaviest
        ? `"${heaviest.displayName}" is largest (${heaviest.instructionsTokens} tokens). Disable unused plugins to save baseline context.`
        : 'Disable unused MCP plugins to shrink baseline overhead.',
    });
  }

  if (activeConv && activeConv.heavySteps.length > 0 && activeConv.heavySteps[0].tokens > 2500) {
    const top = activeConv.heavySteps[0];
    tips.push({
      severity: 'info',
      titleVi: `Có bước output lớn (~${(top.tokens / 1000).toFixed(1)}K tokens)`,
      detailVi: `Step #${top.stepIndex} (${top.type}): nên đọc file theo StartLine/EndLine hoặc lọc output lệnh terminal.`,
      titleEn: `Large step output (~${(top.tokens / 1000).toFixed(1)}K tokens)`,
      detailEn: `Step #${top.stepIndex} (${top.type}): prefer StartLine/EndLine reads and concise terminal output.`,
    });
  }

  const planLabel =
    settings.planPreset === 'custom' ? 'Custom Budget' : PLAN_PRESETS[settings.planPreset].label;

  const revisionKey = [
    activeConv?.id || 'none',
    activeConv?.stepsCount || 0,
    usedTokens,
    h5Turns,
    w7Turns,
    mcp.totalTools,
    skills.length,
    memoryFiles.length,
    settings.planPreset,
    settings.contextWindowTokens,
    settings.alertThresholdPct,
    settings.language,
  ].join(':');

  return {
    generatedAt: new Date().toISOString(),
    revisionKey,
    settings,
    activeConversationId: activeConv?.id || null,
    activeModel: activeConv?.model || 'auto',
    activeTurnCount: activeConv?.turnCount || 0,
    activeStepsCount: activeConv?.stepsCount || 0,
    conversations: conversations.map((c) => ({
      id: c.id,
      title: c.title,
      model: c.model,
      updatedAt: c.updatedAt,
      usedTokens: c.lastPromptTokens + c.lastOutputTokens,
      turnCount: c.turnCount,
    })),
    context: {
      limitTokens,
      usedTokens,
      usedPct,
      freeTokens,
      freePct: Math.max(0, Math.round((freeTokens / limitTokens) * 1000) / 10),
      isEstimatedTotal,
      breakdown,
      mcpDeferredTokens: mcp.totalDeferredTokens,
      mcpToolsCount: mcp.totalTools,
      memoryFilesCount: memoryFiles.length,
      skillsCount: skills.length,
      skillsActivatedCount: skills.filter((s) => s.activatedInSession).length,
      cacheHitPct: activeConv?.cacheHitPct || 0,
      lastTurn: {
        inputTokens: activeConv?.lastInputTokens || 0,
        cacheReadTokens: activeConv?.lastCacheReadTokens || 0,
        outputTokens: activeConv?.lastOutputTokens || 0,
      },
      heavySteps: activeConv?.heavySteps || [],
    },
    details: {
      connectors: mcp.connectors,
      memoryFiles,
      skills,
    },
    quota: {
      planLabel,
      isLocalTelemetry: true,
      fiveHour: {
        usedWeightedTokens: h5Weighted,
        rawInputTokens: h5RawIn,
        rawCacheReadTokens: h5Cache,
        rawOutputTokens: h5Out,
        budgetTokens: h5Budget,
        usedPct: h5UsedPct,
        remainingPct: Math.max(0, 100 - h5UsedPct),
        resetIn: h5Turns > 0 ? formatDurationMs(h5Oldest + 5 * 3600_000 - now) : '5h 0m',
        turnsCount: h5Turns,
      },
      weekly: {
        usedWeightedTokens: w7Weighted,
        rawInputTokens: w7RawIn,
        rawCacheReadTokens: w7Cache,
        rawOutputTokens: w7Out,
        budgetTokens: w7Budget,
        usedPct: w7UsedPct,
        remainingPct: Math.max(0, 100 - w7UsedPct),
        resetIn: w7Turns > 0 ? formatDurationMs(w7Oldest + 7 * 24 * 3600_000 - now) : '7d 0h',
        turnsCount: w7Turns,
      },
    },
    tips,
  };
}

export function buildHandoffSummary(dataDir: string, conversationId?: string): string {
  const targetId = conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID;
  const geminiRoot = getGeminiRoot();
  const candidates = [
    targetId ? path.join(geminiRoot, 'antigravity', 'brain', targetId, '.system_generated', 'logs', 'transcript.jsonl') : '',
    targetId ? path.join(geminiRoot, 'antigravity-cli', 'brain', targetId, '.system_generated', 'logs', 'transcript.jsonl') : '',
  ].filter(Boolean);

  const tPath = candidates.find((p) => fs.existsSync(p));
  if (!tPath) {
    return 'Hãy tóm tắt ngắn gọn trạng thái công việc hiện tại để tôi tiếp tục ở phiên chat mới tiết kiệm token hơn.';
  }

  const lines = fs.readFileSync(tPath, 'utf8').split(/\r?\n/).filter(Boolean);
  const userGoals: string[] = [];
  let lastModelSummary = '';

  for (const line of lines) {
    try {
      const step = JSON.parse(line);
      if (step.type === 'USER_INPUT' && typeof step.content === 'string') {
        userGoals.push(extractUserTitle(step.content));
      } else if (step.type === 'PLANNER_RESPONSE' && typeof step.content === 'string' && step.content.trim()) {
        lastModelSummary = step.content.trim().slice(0, 600);
      }
    } catch {}
  }

  const settings = loadSettings(dataDir);
  if (settings.language === 'en') {
    return [
      'Continue from this compact handoff summary:',
      `- Original goal(s): ${userGoals.slice(0, 3).join(' | ') || 'N/A'}`,
      lastModelSummary ? `- Latest progress:\n${lastModelSummary}` : '',
      '- Please proceed concisely without re-reading large files unnecessarily.',
    ]
      .filter(Boolean)
      .join('\n');
  }

  return [
    'Tiếp tục công việc từ bản tóm tắt chuyển phiên gọn nhẹ sau:',
    `- Mục tiêu ban đầu: ${userGoals.slice(0, 3).join(' | ') || 'Không rõ'}`,
    lastModelSummary ? `- Tiến độ gần nhất:\n${lastModelSummary}` : '',
    '- Vui lòng làm tiếp ngắn gọn, chỉ đọc phần dòng code cần thiết để tiết kiệm token.',
  ]
    .filter(Boolean)
    .join('\n');
}
