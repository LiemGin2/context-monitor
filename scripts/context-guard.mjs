import fs from 'node:fs';
import path from 'node:path';

// Lightweight, zero-model-token threshold alert hook.
// Reads stdin payload from Antigravity PostInvocation and emits user_markdown ONLY when crossing 75% or 90%.
async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  if (!raw.trim()) {
    process.stdout.write('{}');
    return;
  }

  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    process.stdout.write('{}');
    return;
  }

  const transcriptPath = input.transcriptPath;
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    process.stdout.write('{}');
    return;
  }

  const dataDir = process.env.PLUGIN_DATA || path.join(process.cwd(), '.data');
  let threshold = 75;
  let limit = 1_000_000;
  let lang = 'vi';
  try {
    const cfgPath = path.join(dataDir, 'settings.json');
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (typeof cfg.alertThresholdPct === 'number') threshold = cfg.alertThresholdPct;
      if (typeof cfg.contextWindowTokens === 'number') limit = cfg.contextWindowTokens;
      if (cfg.language === 'en' || cfg.language === 'vi') lang = cfg.language;
    }
  } catch {}

  if (threshold <= 0) {
    process.stdout.write('{}');
    return;
  }

  // Read tail of transcript for the latest PLANNER_RESPONSE
  const stat = fs.statSync(transcriptPath);
  const readBytes = Math.min(stat.size, 65536);
  const fd = fs.openSync(transcriptPath, 'r');
  const buf = Buffer.alloc(readBytes);
  fs.readSync(fd, buf, 0, readBytes, Math.max(0, stat.size - readBytes));
  fs.closeSync(fd);

  const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
  let lastUsed = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const step = JSON.parse(lines[i]);
      if (step.type === 'PLANNER_RESPONSE') {
        lastUsed = Number(step.input_tokens || 0) + Number(step.cache_read_tokens || 0) + Number(step.output_tokens || 0);
        break;
      }
    } catch {}
  }

  const pct = Math.round((lastUsed / limit) * 100);
  const tier = pct >= 90 ? 90 : pct >= threshold ? threshold : 0;
  if (tier === 0) {
    process.stdout.write('{}');
    return;
  }

  // Only alert once per conversation per tier
  const statePath = path.join(dataDir, 'hook-alerts.json');
  let state = {};
  try {
    if (fs.existsSync(statePath)) state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {}

  const convId = input.conversationId || 'default';
  if ((state[convId] || 0) >= tier) {
    process.stdout.write('{}');
    return;
  }

  try {
    fs.mkdirSync(dataDir, { recursive: true });
    state[convId] = tier;
    fs.writeFileSync(statePath, JSON.stringify(state), 'utf8');
  } catch {}

  const msg =
    lang === 'en'
      ? `> **Context Monitor (${pct}% used — ${Math.round(lastUsed / 1000)}K / ${Math.round(limit / 1000)}K):** Context is getting heavy. Consider \`/compact\` or starting a fresh session with a handoff summary to save quota.`
      : `> **Context Monitor (đã dùng ${pct}% — ${Math.round(lastUsed / 1000)}K / ${Math.round(limit / 1000)}K):** Ngữ cảnh đang khá dày. Bạn nên chạy \`/compact\` hoặc tạo tóm tắt chuyển phiên trong bảng **Context** để tiết kiệm token & quota.`;

  process.stdout.write(
    JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: '',
            metadata: { user_markdown: msg },
          },
        },
      ],
    })
  );
}

main().catch(() => process.stdout.write('{}'));
