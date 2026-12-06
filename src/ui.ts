import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type { ContextSnapshot } from './telemetry.js';

const app = new App({ name: 'Context Monitor', version: '1.0.0' });

let snapshot: ContextSnapshot | null = null;
let lastRenderedRev = '';
let selectedConversationId: string | undefined;
let showAllConnectors = false;
let showSettings = false;
let handoffText = '';
let toastMsg = '';
let loadError = '';
let liveEnabled = true;
let pollTimer: number | null = null;
let isFetching = false;
const expandedSections = new Set<string>();

function fmtK(n: number): string {
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function quotaColor(remainingPct: number): string {
  if (remainingPct >= 50) return '#16a34a';
  if (remainingPct >= 20) return '#d97706';
  return '#dc2626';
}

function t(vi: string, en: string): string {
  return snapshot?.settings.language === 'en' ? en : vi;
}

function fmtTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '';
  }
}

function render(force = false) {
  const root = document.getElementById('root');
  if (!root) return;

  if (!snapshot) {
    if (loadError) {
      root.innerHTML = `
        <div class="error-box">
          <div style="font-weight:600;margin-bottom:6px">${t('Không tải được dữ liệu Context Monitor', 'Failed to load Context Monitor')}</div>
          <div style="margin-bottom:10px;opacity:0.9">${escapeHtml(loadError)}</div>
          <button id="retryBtn" class="action-btn primary" style="max-width:140px">${t('Thử lại', 'Retry')}</button>
        </div>`;
      document.getElementById('retryBtn')?.addEventListener('click', () => {
        loadError = '';
        render(true);
        void refreshSnapshot(selectedConversationId, true);
      });
      return;
    }
    root.innerHTML = `<div class="loading">${t('Đang tải dữ liệu Context Monitor...', 'Loading Context Monitor...')}</div>`;
    return;
  }

  const s = snapshot;
  const uiStateKey = `${s.revisionKey}|${showAllConnectors}|${showSettings}|${handoffText.length}|${toastMsg}|${liveEnabled}|${Array.from(expandedSections).join(',')}`;
  if (!force && uiStateKey === lastRenderedRev) {
    const timeEl = document.getElementById('lastSyncTime');
    if (timeEl) timeEl.textContent = fmtTime(s.generatedAt);
    return;
  }
  lastRenderedRev = uiStateKey;

  const c = s.context;
  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  const canSendMessage = Boolean(caps?.message);
  const canUpdateCtx = Boolean(caps?.updateModelContext);

  const convOptions = s.conversations.length
    ? s.conversations
        .map(
          (cv) =>
            `<option value="${escapeHtml(cv.id)}" ${cv.id === s.activeConversationId ? 'selected' : ''}>${escapeHtml(cv.title)} (${fmtK(cv.usedTokens)})</option>`
        )
        .join('')
    : `<option value="">${t('Chưa có hội thoại', 'No active chat')}</option>`;

  const barSegments = c.breakdown
    .filter((b) => b.tokens > 0)
    .map(
      (b) =>
        `<div class="seg" style="width:${Math.max(0.6, b.pct)}%;background:${b.color}" title="${escapeHtml(b.label)}: ${fmtK(b.tokens)} (${b.pct}%)"></div>`
    )
    .join('');

  const breakdownRows = c.breakdown
    .map(
      (b) => `
      <div class="b-row">
        <span class="dot-sq" style="background:${b.color}"></span>
        <span class="b-label">${escapeHtml(b.label)}</span>
        <span class="b-val">${fmtK(b.tokens)}</span>
        <span class="b-pct">${b.pct.toFixed(1)}%</span>
      </div>`
    )
    .join('');

  const visibleConnectors = showAllConnectors
    ? s.details.connectors
    : s.details.connectors.slice(0, 3);
  const hiddenCount = Math.max(0, s.details.connectors.length - 3);

  const connectorRows = visibleConnectors.length
    ? visibleConnectors
        .map((cn) => {
          const initial = escapeHtml((cn.displayName[0] || 'M').toUpperCase());
          return `
          <div class="conn-row">
            <div class="conn-left">
              <span class="conn-avatar">${initial}</span>
              <div class="conn-meta">
                <div class="conn-name">${escapeHtml(cn.displayName)}</div>
                <div class="conn-sub">${cn.toolCount} tools · ${fmtK(cn.instructionsTokens)} instr</div>
              </div>
            </div>
            <span class="status-connected">${escapeHtml(cn.status)}</span>
          </div>`;
        })
        .join('')
    : `<div class="detail-sub">${t('Chưa phát hiện MCP connector nào', 'No MCP connectors detected')}</div>`;

  const mcpExpanded = expandedSections.has('mcp');
  const memExpanded = expandedSections.has('mem');
  const skillsExpanded = expandedSections.has('skills');
  const heavyExpanded = expandedSections.has('heavy');

  const mcpToolsBody = s.details.connectors
    .flatMap((cn) =>
      cn.tools.map(
        (tl) => `
        <div class="detail-item">
          <span class="detail-name">${escapeHtml(cn.displayName)} / ${escapeHtml(tl.name)}</span>
          <span class="detail-sub">${fmtK(tl.deferredTokens)} deferred</span>
        </div>`
      )
    )
    .slice(0, 40)
    .join('');

  const memBody = s.details.memoryFiles.length
    ? s.details.memoryFiles
        .map(
          (m) => `
        <div class="detail-item">
          <span class="detail-name" title="${escapeHtml(m.path)}">${escapeHtml(m.name)} (${escapeHtml(m.scope)})</span>
          <span class="detail-sub">${fmtK(m.tokens)} tok</span>
        </div>`
        )
        .join('')
    : `<div class="detail-sub">${t('Không có file rule/memory nào đang bật', 'No active memory/rule files')}</div>`;

  const skillsBody = s.details.skills
    .map(
      (sk) => `
      <div class="detail-item">
        <span class="detail-name" title="${escapeHtml(sk.path)}">${escapeHtml(sk.name)} ${sk.activatedInSession ? '★' : ''}</span>
        <span class="detail-sub">${sk.activatedInSession ? fmtK(sk.fullTokens) + ' full' : fmtK(sk.metadataTokens) + ' meta'}</span>
      </div>`
    )
    .join('');

  const heavyBody = c.heavySteps.length
    ? c.heavySteps
        .map(
          (hs) => `
        <div class="detail-item">
          <span class="detail-name">#${hs.stepIndex} ${escapeHtml(hs.type)}: ${escapeHtml(hs.preview)}</span>
          <span class="detail-sub">~${fmtK(hs.tokens)}</span>
        </div>`
        )
        .join('')
    : `<div class="detail-sub">${t('Chưa có bước nào phình to bất thường', 'No oversized steps detected')}</div>`;

  const h5 = s.quota.fiveHour;
  const w7 = s.quota.weekly;
  const h5Color = quotaColor(h5.remainingPct);
  const w7Color = quotaColor(w7.remainingPct);

  const tipsHtml = s.tips
    .map(
      (tip) => `
      <div class="tip-card ${tip.severity}">
        <div class="tip-title">${escapeHtml(s.settings.language === 'en' ? tip.titleEn : tip.titleVi)}</div>
        <div class="tip-detail">${escapeHtml(s.settings.language === 'en' ? tip.detailEn : tip.detailVi)}</div>
      </div>`
    )
    .join('');

  root.innerHTML = `
    <div class="header">
      <span class="header-title">Context</span>
      <select id="convSelect" class="conv-select" title="${t('Chọn hội thoại', 'Select conversation')}">
        ${convOptions}
      </select>
      <button id="liveBtn" class="live-pill ${liveEnabled ? 'active' : ''}" title="${t('Bật/tắt tự động cập nhật realtime (2s)', 'Toggle realtime auto-refresh (2s)')}">
        <span class="live-dot"></span>
        <span>${liveEnabled ? 'Live' : 'Paused'}</span>
      </button>
      <button id="refreshBtn" class="icon-btn" title="${t('Làm mới ngay', 'Refresh now')}">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/>
        </svg>
      </button>
      <button id="settingsBtn" class="icon-btn" title="${t('Cài đặt hạn mức & cảnh báo', 'Budget & alert settings')}">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l-.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.77 1.02 1.42 1.12H21a2 2 0 1 1 0 4h-.09c-.65.1-1.16.52-1.51 1.12z"/>
        </svg>
      </button>
    </div>

    <div class="sub-meta-bar">
      <span>${escapeHtml(s.activeModel)} · ${s.activeTurnCount} turns · ${s.activeStepsCount} steps</span>
      <span>${t('Cập nhật', 'Sync')}: <span id="lastSyncTime">${fmtTime(s.generatedAt)}</span></span>
    </div>

    <div class="settings-panel ${showSettings ? 'open' : ''}">
      <div class="field-row">
        <span>${t('Gói / Hạn mức', 'Plan Preset')}</span>
        <select id="setPlan">
          <option value="google_ai_pro" ${s.settings.planPreset === 'google_ai_pro' ? 'selected' : ''}>Google AI Pro</option>
          <option value="google_ai_ultra" ${s.settings.planPreset === 'google_ai_ultra' ? 'selected' : ''}>Google AI Ultra</option>
          <option value="free" ${s.settings.planPreset === 'free' ? 'selected' : ''}>Free Tier</option>
          <option value="custom" ${s.settings.planPreset === 'custom' ? 'selected' : ''}>Custom</option>
        </select>
      </div>
      <div class="field-row">
        <span>${t('Cửa sổ Context', 'Context Window')}</span>
        <input id="setCtxWindow" type="number" value="${s.settings.contextWindowTokens}" />
      </div>
      <div class="field-row">
        <span>${t('Ngưỡng cảnh báo (%)', 'Alert Threshold (%)')}</span>
        <input id="setThreshold" type="number" min="0" max="99" value="${s.settings.alertThresholdPct}" />
      </div>
      <div class="field-row">
        <span>${t('Ngôn ngữ', 'Language')}</span>
        <select id="setLang">
          <option value="vi" ${s.settings.language === 'vi' ? 'selected' : ''}>Tiếng Việt</option>
          <option value="en" ${s.settings.language === 'en' ? 'selected' : ''}>English</option>
        </select>
      </div>
      <button id="saveSettingsBtn" class="action-btn primary">${t('Lưu cấu hình', 'Save Settings')}</button>
    </div>

    <div class="hero-row">
      <span class="hero-pct">${c.usedPct.toFixed(c.usedPct >= 10 ? 0 : 1)}% used</span>
      <span class="hero-right">
        <span class="cache-pill" title="Prompt Cache Hit Rate">⚡ Cache ${c.cacheHitPct}%</span>
        <span>${fmtK(c.usedTokens)} / ${fmtK(c.limitTokens)}</span>
      </span>
    </div>

    <div class="segmented-bar">${barSegments}</div>

    <div class="breakdown-list">
      ${breakdownRows}
      <div class="b-row">
        <span class="dot-free"></span>
        <span class="b-label muted">Free space</span>
        <span class="b-val">${fmtK(c.freeTokens)}</span>
        <span class="b-pct">${c.freePct.toFixed(1)}%</span>
      </div>
      <div class="b-row">
        <span class="dot-sq" style="background:#cbd5e1"></span>
        <span class="b-label muted">MCP tools (deferred)</span>
        <span class="b-val">${fmtK(c.mcpDeferredTokens)}</span>
        <span class="b-pct">—</span>
      </div>
    </div>

    <div class="accordion-group">
      <button class="acc-btn" data-acc="mcp" aria-expanded="${mcpExpanded}">
        <span class="acc-left">
          <svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
          <span>MCP tools</span>
        </span>
        <span class="acc-count">${c.mcpToolsCount}</span>
      </button>
      <div class="acc-body ${mcpExpanded ? 'open' : ''}">${mcpToolsBody || '<div class="detail-sub">0 tools</div>'}</div>

      <button class="acc-btn" data-acc="mem" aria-expanded="${memExpanded}">
        <span class="acc-left">
          <svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
          <span>Memory files</span>
        </span>
        <span class="acc-count">${c.memoryFilesCount}</span>
      </button>
      <div class="acc-body ${memExpanded ? 'open' : ''}">${memBody}</div>

      <button class="acc-btn" data-acc="skills" aria-expanded="${skillsExpanded}">
        <span class="acc-left">
          <svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
          <span>Skills (${c.skillsActivatedCount} active)</span>
        </span>
        <span class="acc-count">${c.skillsCount}</span>
      </button>
      <div class="acc-body ${skillsExpanded ? 'open' : ''}">${skillsBody}</div>

      <button class="acc-btn" data-acc="heavy" aria-expanded="${heavyExpanded}">
        <span class="acc-left">
          <svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
          <span>${t('Bước tốn nhiều token', 'Heavy steps')}</span>
        </span>
        <span class="acc-count">${c.heavySteps.length}</span>
      </button>
      <div class="acc-body ${heavyExpanded ? 'open' : ''}">${heavyBody}</div>
    </div>

    <div class="section">
      <div class="section-head">
        <span class="section-title">Connectors</span>
      </div>
      <div class="connector-list">${connectorRows}</div>
      ${
        hiddenCount > 0
          ? `<button id="seeMoreBtn" class="see-more-btn">${
              showAllConnectors ? t('Thu gọn', 'Show less') : `See more (${hiddenCount})`
            }</button>`
          : ''
      }
    </div>

    <div class="section">
      <div class="section-head">
        <span class="section-title">
          Quota
          <span class="plan-badge">${escapeHtml(s.quota.planLabel)}</span>
        </span>
        <button id="refreshQuotaBtn" class="icon-btn" title="${t('Cập nhật Quota', 'Refresh Quota')}">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/>
          </svg>
        </button>
      </div>
      <div class="quota-sublabel">Gemini Models · <span style="font-weight:400;color:var(--text-tertiary)">${t('Đo từ lịch sử máy cục bộ', 'Local rolling telemetry')}</span></div>

      <div class="quota-block">
        <div class="quota-row-top">
          <span class="quota-window">5h · <span class="quota-reset">${escapeHtml(h5.resetIn)}</span></span>
          <span class="quota-pct"><span class="status-dot" style="background:${h5Color}"></span>${h5.remainingPct}%</span>
        </div>
        <div class="q-track"><div class="q-fill" style="width:${h5.remainingPct}%;background:${h5Color}"></div></div>
        <div class="q-caption">${fmtK(h5.usedWeightedTokens)} / ${fmtK(h5.budgetTokens)} weighted · in ${fmtK(h5.rawInputTokens)} · cache ${fmtK(h5.rawCacheReadTokens)} · out ${fmtK(h5.rawOutputTokens)}</div>
      </div>

      <div class="quota-block">
        <div class="quota-row-top">
          <span class="quota-window">Weekly · <span class="quota-reset">${escapeHtml(w7.resetIn)}</span></span>
          <span class="quota-pct"><span class="status-dot" style="background:${w7Color}"></span>${w7.remainingPct}%</span>
        </div>
        <div class="q-track"><div class="q-fill" style="width:${w7.remainingPct}%;background:${w7Color}"></div></div>
        <div class="q-caption">${fmtK(w7.usedWeightedTokens)} / ${fmtK(w7.budgetTokens)} weighted · ${w7.turnsCount} turns</div>
      </div>
    </div>

    <div class="section">
      <div class="section-head">
        <span class="section-title">${t('Tối ưu thông minh & Tiết kiệm', 'Smart Efficiency Advisor')}</span>
      </div>
      <div class="tips-list">${tipsHtml}</div>
      <div class="actions-row">
        <button id="handoffBtn" class="action-btn">${t('Tạo Handoff gọn', 'Build Handoff')}</button>
        ${canUpdateCtx ? `<button id="attachAuditBtn" class="action-btn">${t('Đính kèm Audit', 'Attach Audit')}</button>` : ''}
        ${canSendMessage ? `<button id="compactBtn" class="action-btn primary">${t('Gửi gợi ý tối ưu', 'Ask to Optimize')}</button>` : ''}
      </div>
      ${handoffText ? `<div class="handoff-box">${escapeHtml(handoffText)}</div>` : ''}
      ${toastMsg ? `<div class="toast">${escapeHtml(toastMsg)}</div>` : ''}
    </div>
  `;

  bindEvents();
}

function showToast(msg: string) {
  toastMsg = msg;
  render(true);
  setTimeout(() => {
    if (toastMsg === msg) {
      toastMsg = '';
      render(true);
    }
  }, 3200);
}

async function refreshSnapshot(convId?: string, forceRefresh = false) {
  if (isFetching) return;
  isFetching = true;
  const btn = document.getElementById('refreshBtn');
  if (forceRefresh) btn?.classList.add('spinning');
  try {
    const args: Record<string, unknown> = {};
    if (convId || selectedConversationId) args.conversationId = convId || selectedConversationId;
    if (forceRefresh) args.forceRefresh = true;

    const res = await app.callServerTool({
      name: 'get_context_snapshot',
      arguments: args,
    });
    if (res.isError) {
      loadError = res.content?.map((c: any) => c.text).join(' ') || 'Server returned an error';
    } else if (res.structuredContent) {
      loadError = '';
      snapshot = res.structuredContent as unknown as ContextSnapshot;
      if (!selectedConversationId) {
        selectedConversationId = snapshot.activeConversationId || undefined;
      }
    }
  } catch (err) {
    loadError = err instanceof Error ? err.message : String(err);
  } finally {
    isFetching = false;
    btn?.classList.remove('spinning');
    render();
  }
}

function startPolling() {
  if (pollTimer !== null) return;
  pollTimer = window.setInterval(() => {
    if (!liveEnabled || document.visibilityState !== 'visible' || showSettings) return;
    void refreshSnapshot(selectedConversationId, false);
  }, 2000);
}

function bindEvents() {
  document.getElementById('convSelect')?.addEventListener('change', (e) => {
    const val = (e.target as HTMLSelectElement).value;
    selectedConversationId = val || undefined;
    void refreshSnapshot(selectedConversationId, false);
  });

  document.getElementById('liveBtn')?.addEventListener('click', () => {
    liveEnabled = !liveEnabled;
    render(true);
    if (liveEnabled) void refreshSnapshot(selectedConversationId, false);
  });

  document.getElementById('refreshBtn')?.addEventListener('click', () => {
    void refreshSnapshot(selectedConversationId, true);
  });

  document.getElementById('refreshQuotaBtn')?.addEventListener('click', () => {
    void refreshSnapshot(selectedConversationId, true);
  });

  document.getElementById('settingsBtn')?.addEventListener('click', () => {
    showSettings = !showSettings;
    render(true);
  });

  document.getElementById('seeMoreBtn')?.addEventListener('click', () => {
    showAllConnectors = !showAllConnectors;
    render(true);
  });

  document.querySelectorAll('.acc-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-acc');
      if (!key) return;
      if (expandedSections.has(key)) expandedSections.delete(key);
      else expandedSections.add(key);
      render(true);
    });
  });

  document.getElementById('saveSettingsBtn')?.addEventListener('click', async () => {
    const planPreset = (document.getElementById('setPlan') as HTMLSelectElement).value as any;
    const contextWindowTokens = Number((document.getElementById('setCtxWindow') as HTMLInputElement).value) || 1_000_000;
    const alertThresholdPct = Number((document.getElementById('setThreshold') as HTMLInputElement).value) || 75;
    const language = (document.getElementById('setLang') as HTMLSelectElement).value as 'vi' | 'en';

    const res = await app.callServerTool({
      name: 'save_monitor_settings',
      arguments: { planPreset, contextWindowTokens, alertThresholdPct, language },
    });
    if (res.structuredContent) {
      snapshot = res.structuredContent as unknown as ContextSnapshot;
    }
    showSettings = false;
    showToast(language === 'en' ? 'Settings saved!' : 'Đã lưu cấu hình!');
  });

  document.getElementById('handoffBtn')?.addEventListener('click', async () => {
    const res = await app.callServerTool({
      name: 'build_handoff_prompt',
      arguments: selectedConversationId ? { conversationId: selectedConversationId } : {},
    });
    const txt = (res.structuredContent as any)?.handoffPrompt || '';
    handoffText = txt;
    try {
      await navigator.clipboard.writeText(txt);
      showToast(t('Đã tạo & copy Handoff vào clipboard!', 'Handoff built & copied!'));
    } catch {
      render(true);
    }
  });

  document.getElementById('attachAuditBtn')?.addEventListener('click', async () => {
    if (!snapshot) return;
    const c = snapshot.context;
    const audit = `[Context Monitor] Used: ${c.usedPct}% (${fmtK(c.usedTokens)}/${fmtK(c.limitTokens)}), Cache Hit: ${c.cacheHitPct}%, MCP instr: ${fmtK(c.breakdown.find((b) => b.key === 'mcp_instructions')?.tokens || 0)}. Keep responses concise and use targeted StartLine/EndLine reads.`;
    await app.updateModelContext({ content: [{ type: 'text', text: audit }] });
    showToast(t('Đã đính kèm Context Audit vào tin nhắn kế tiếp!', 'Attached audit to your next message!'));
  });

  document.getElementById('compactBtn')?.addEventListener('click', async () => {
    await app.sendMessage({
      role: 'user',
      content: [
        {
          type: 'text',
          text: t(
            'Hãy tóm tắt ngắn gọn các quyết định chính và tiến độ hiện tại để tôi tiết kiệm context cho các bước tiếp theo.',
            'Please concisely summarize key decisions and current progress so we save context for the next steps.'
          ),
        },
      ],
    });
    showToast(t('Đã gửi yêu cầu tối ưu vào chat!', 'Sent optimization prompt to chat!'));
  });
}

function applyTheme(ctx: ReturnType<App['getHostContext']>) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    loadError = '';
    snapshot = result.structuredContent as unknown as ContextSnapshot;
    if (!selectedConversationId) {
      selectedConversationId = snapshot.activeConversationId || undefined;
    }
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  applyTheme(ctx);
};

async function init() {
  try {
    await app.connect();
    applyTheme(app.getHostContext());
    if (!snapshot) {
      await refreshSnapshot(undefined, false);
    } else {
      render();
    }
    startPolling();
  } catch (err) {
    loadError = err instanceof Error ? err.message : String(err);
    render(true);
  }
}

void init();
