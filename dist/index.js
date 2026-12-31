const DEFAULTS = Object.freeze({
  idleSummary: true,
})

const MAX_HISTORY = 6
const MAX_TRACKERS = 8
const TOOL_DONE_STATUSES = new Set([
  'completed',
  'failed',
  'ended',
  'cancelled',
  'canceled',
  'error',
  'success',
])

function localeIsZh(value) {
  return String(value || '').toLowerCase().startsWith('zh')
}

function finiteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function readBool(value, fallback) {
  if (typeof value === 'boolean') return value
  if (value === 'true' || value === 1 || value === '1') return true
  if (value === 'false' || value === 0 || value === '0') return false
  return fallback
}

function h(tag, props, ...children) {
  const node = document.createElement(tag)
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null) continue
      if (key === 'class') node.className = String(value)
      else if (key === 'text') node.textContent = String(value)
      else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value)
      else if (key === 'disabled') node.disabled = Boolean(value)
      else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value)
      } else {
        node.setAttribute(key, String(value))
      }
    }
  }
  const append = (child) => {
    if (child === undefined || child === null || child === false) return
    if (Array.isArray(child)) {
      for (const item of child) append(item)
      return
    }
    if (typeof child === 'object' && child.nodeType) node.append(child)
    else if (typeof child === 'string' || typeof child === 'number') node.append(String(child))
    else node.append(document.createTextNode(String(child)))
  }
  for (const child of children) append(child)
  return node
}

/**
 * Pull exact speed from one engine turn. Each LLM step ends with an item that
 * carries `debug.usage.output` plus `debug.timing.stream_ms` / `first_token_ms`
 * (the last item of a step: assistant_message for a plain answer, tool_call when
 * the step invoked tools). Weighted turn speed = timed output tokens / decode ms.
 */
export function extractTurnStats(turn) {
  if (!turn || typeof turn !== 'object') return null
  const items = Array.isArray(turn.items) ? turn.items : []
  const debugItems = items.filter((item) => item && item.debug && item.debug.usage && item.debug.timing)
  if (debugItems.length === 0) return null

  let sumOut = 0
  let timedTokens = 0
  let streamMs = 0
  let ttftMs = null
  let model = ''
  let lastStepTps = null

  for (const item of debugItems) {
    const dbg = item.debug
    const out = finiteNumber(dbg.usage.output)
    if (out === null || out < 0) continue
    sumOut += out

    const stream = finiteNumber(dbg.timing.stream_ms) ?? finiteNumber(dbg.timing.server_decode_ms)
    const first = finiteNumber(dbg.timing.first_token_ms)
    if (ttftMs === null && first !== null && first >= 0) ttftMs = first
    if (typeof dbg.model === 'string' && dbg.model) model = dbg.model

    if (out > 0 && stream !== null && stream > 0) {
      streamMs += stream
      timedTokens += out
      const stepTps = out / (stream / 1000)
      if (stepTps > 0 && stepTps <= 1500) lastStepTps = stepTps
    }
  }

  const turnOut = finiteNumber(turn.usage && turn.usage.output)
  const outputTokens = turnOut !== null && turnOut >= 0 ? turnOut : sumOut
  const rawTps = timedTokens > 0 && streamMs > 0 ? timedTokens / (streamMs / 1000) : null
  const tps = rawTps !== null && rawTps > 0 && rawTps <= 1500 ? rawTps : null
  const endedAt =
    typeof turn.ended_at === 'string'
      ? turn.ended_at
      : typeof turn.started_at === 'string'
        ? turn.started_at
        : ''

  return {
    turnId: typeof turn.turn_id === 'string' ? turn.turn_id : '',
    outputTokens,
    timedTokens,
    streamMs: streamMs > 0 ? streamMs : null,
    tps,
    lastStepTps,
    ttftMs,
    model,
    steps: debugItems.length,
    durationMs: finiteNumber(turn.duration_ms),
    endedAt,
  }
}

function formatTpsNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  if (value >= 100) return String(Math.round(value))
  const rounded = Math.round(value * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

function formatTps(value) {
  const text = formatTpsNumber(value)
  return text === '—' ? '—' : `${text} tok/s`
}

function formatInt(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  return Math.round(value).toLocaleString('en-US')
}

function formatMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  const s = ms / 1000
  if (s >= 60) {
    const m = Math.floor(s / 60)
    const rem = Math.round(s - m * 60)
    return `${m}m ${rem}s`
  }
  return `${s >= 10 ? s.toFixed(1) : s.toFixed(2)} s`
}

export async function activate(ctx) {
  const state = { settings: { ...DEFAULTS } }
  let isZh = localeIsZh(ctx.env && ctx.env.locale)
  let activeSessionId = ''
  let cardHandle = null
  let watchedSub = null
  let watchedSessionId = ''
  const sessions = new Map()
  const timers = new Set()
  const listeners = new Set()

  const tr = (zh, en) => (isZh ? zh : en)

  function addSub(disposable) {
    if (disposable && typeof disposable.dispose === 'function' && ctx.subscriptions) {
      ctx.subscriptions.push(disposable)
    }
  }

  function emit() {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        /* card render must not break the event pipeline */
      }
    }
  }

  function createTracker(id) {
    return {
      id,
      busy: false,
      toolCalls: new Set(),
      toolName: '',
      lastEventAt: 0,
      lastTurn: null,
      history: [],
      loaded: false,
      loading: false,
    }
  }

  function ensureTracker(id) {
    if (!id) return null
    let tracker = sessions.get(id)
    if (!tracker) {
      tracker = createTracker(id)
      sessions.set(id, tracker)
      while (sessions.size > MAX_TRACKERS) {
        const oldest = sessions.keys().next().value
        if (oldest === activeSessionId || oldest === id) break
        sessions.delete(oldest)
      }
    }
    return tracker
  }

  function activeTracker() {
    return activeSessionId ? ensureTracker(activeSessionId) : null
  }

  async function loadSettings() {
    let raw = null
    try {
      raw = await ctx.settings.get()
    } catch {
      raw = null
    }
    const source =
      raw && typeof raw === 'object' && raw.settings && typeof raw.settings === 'object' ? raw.settings : raw || {}
    return {
      idleSummary: readBool(source.idleSummary, DEFAULTS.idleSummary),
    }
  }

  async function loadTurns(sessionId) {
    if (!sessionId || !ctx.session || typeof ctx.session.listTurns !== 'function') return
    const tracker = ensureTracker(sessionId)
    if (!tracker || tracker.loading) return
    tracker.loading = true
    let list = []
    try {
      const raw = await ctx.session.listTurns({ sessionId, limit: 8 })
      list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.turns) ? raw.turns : []
    } catch {
      list = []
    } finally {
      tracker.loading = false
    }

    const stats = []
    for (const turn of list) {
      const extracted = extractTurnStats(turn)
      if (extracted && typeof extracted.tps === 'number' && extracted.tps > 0) stats.push(extracted)
    }

    // If the session was switched away mid-turn, turn.end may have been missed;
    // a completed turn list means we should drop the stale busy indicator.
    const hasRunningTurn = list.some((turn) => turn && turn.status === 'running')
    const clearedStaleBusy =
      tracker.busy &&
      !hasRunningTurn &&
      sessionId === activeSessionId &&
      Date.now() - tracker.lastEventAt > 5000
    if (clearedStaleBusy) {
      tracker.busy = false
      tracker.toolCalls.clear()
      tracker.toolName = ''
    }
    tracker.loaded = true

    if (stats.length > 0) {
      tracker.lastTurn = stats[stats.length - 1]
      tracker.history = stats.slice(-MAX_HISTORY).reverse()
    }
    if (sessionId === activeSessionId && (stats.length > 0 || clearedStaleBusy)) {
      emit()
      updateCard()
    }
  }

  function scheduleLoad(sessionId, delay) {
    const timer = setTimeout(() => {
      timers.delete(timer)
      void loadTurns(sessionId)
    }, delay)
    timers.add(timer)
  }

  function syncWatchedSession(sessionId) {
    if (sessionId === watchedSessionId && (watchedSub || !sessionId)) return
    if (watchedSub) {
      try {
        if (typeof watchedSub.dispose === 'function') watchedSub.dispose()
      } catch {
        /* already disposed */
      }
      watchedSub = null
    }
    watchedSessionId = ''
    if (!sessionId || !ctx.session || typeof ctx.session.onEvent !== 'function') return
    try {
      // An explicit per-session subscription makes the host keep streaming this
      // conversation even while the chat view is not mounted.
      watchedSub = ctx.session.onEvent(sessionId, onSessionEvent)
      watchedSessionId = sessionId
    } catch {
      watchedSub = null
      watchedSessionId = ''
    }
  }

  function setActiveSession(next) {
    const normalized = typeof next === 'string' ? next : ''
    if (normalized === activeSessionId) return
    activeSessionId = normalized
    syncWatchedSession(normalized)
    if (!normalized) {
      emit()
      updateCard()
      return
    }
    const tracker = ensureTracker(normalized)
    emit()
    updateCard()
    if (tracker) void loadTurns(normalized)
  }

  function handleTurnStart(sid, now) {
    const tracker = ensureTracker(sid)
    if (!tracker) return
    tracker.busy = true
    tracker.toolCalls.clear()
    tracker.toolName = ''
    tracker.lastEventAt = now
    if (sid === activeSessionId) {
      emit()
      updateCard()
    }
  }

  function handleToolCall(sid, ev, now) {
    const tracker = sessions.get(sid)
    if (!tracker || !tracker.busy) return
    const data = ev.data && typeof ev.data === 'object' ? ev.data : {}
    const toolCallId =
      (typeof ev.toolCallId === 'string' && ev.toolCallId) ||
      (typeof data.toolCallId === 'string' && data.toolCallId) ||
      ''
    const toolName =
      (typeof ev.toolName === 'string' && ev.toolName) ||
      (typeof data.toolName === 'string' && data.toolName) ||
      ''
    const status = String(ev.status ?? data.status ?? '').toLowerCase()
    if (toolName) tracker.toolName = toolName
    const key = toolCallId || toolName || 'tool'
    if (TOOL_DONE_STATUSES.has(status)) tracker.toolCalls.delete(key)
    else tracker.toolCalls.add(key)
    tracker.lastEventAt = now
    if (sid === activeSessionId) {
      emit()
      updateCard()
    }
  }

  function handleTurnEnd(sid, now) {
    const tracker = ensureTracker(sid)
    if (!tracker) return
    tracker.busy = false
    tracker.toolCalls.clear()
    tracker.toolName = ''
    tracker.lastEventAt = now
    if (sid === activeSessionId) {
      emit()
      updateCard()
    }
    scheduleLoad(sid, 0)
    scheduleLoad(sid, 350)
  }

  function handleEvent(ev) {
    if (!ev || typeof ev !== 'object') return
    const type = ev.type
    if (type === 'session.activated') {
      setActiveSession(typeof ev.sessionId === 'string' ? ev.sessionId : '')
      return
    }
    const sid = typeof ev.sessionId === 'string' ? ev.sessionId : ''
    if (!sid) return
    if (ev.agentId && ev.agentId !== 'main' && type === 'tool.call') return
    const now = Date.now()
    if (type === 'turn.start') handleTurnStart(sid, now)
    else if (type === 'turn.end') handleTurnEnd(sid, now)
    else if (type === 'tool.call') handleToolCall(sid, ev, now)
  }

  function onSessionEvent(ev) {
    handleEvent(ev)
  }

  function toneColor(tone) {
    if (tone === 'success') return 'var(--color-success)'
    if (tone === 'warning') return 'var(--color-warning)'
    if (tone === 'danger') return 'var(--color-danger)'
    if (tone === 'info') return 'var(--color-accent)'
    return 'var(--color-text-faint)'
  }

  function statusOf(tracker) {
    if (!tracker) {
      return { key: 'idle', busy: false, value: null, exact: false, label: tr('空闲', 'Idle'), tone: 'neutral' }
    }
    if (tracker.busy) {
      if (tracker.toolCalls.size > 0) {
        return {
          key: 'tool',
          busy: true,
          value: null,
          exact: false,
          label: tr('工具执行中', 'Running tool'),
          tone: 'info',
        }
      }
      return {
        key: 'generating',
        busy: true,
        value: null,
        exact: false,
        label: tr('生成中', 'Generating'),
        tone: 'info',
      }
    }
    const value = tracker.lastTurn && typeof tracker.lastTurn.tps === 'number' ? tracker.lastTurn.tps : null
    return {
      key: 'idle',
      busy: false,
      value,
      exact: value !== null,
      label: tr('空闲', 'Idle'),
      tone: 'neutral',
    }
  }

  function summary() {
    if (!activeSessionId) return { text: '—', tone: 'neutral' }
    const info = statusOf(activeTracker())
    if (info.busy) {
      if (info.key === 'tool') return { text: tr('工具执行中', 'Running tool'), tone: 'info' }
      return { text: tr('生成中…', 'Generating…'), tone: 'info' }
    }
    if (state.settings.idleSummary && typeof info.value === 'number' && Number.isFinite(info.value)) {
      return { text: `${formatTpsNumber(info.value)} tok/s`, tone: 'neutral' }
    }
    return { text: tr('空闲', 'Idle'), tone: 'neutral' }
  }

  function updateCard() {
    if (!cardHandle || typeof cardHandle.setSummary !== 'function') return
    const info = summary()
    try {
      cardHandle.setSummary(info.text, info.tone)
    } catch {
      /* host may have torn down the card */
    }
  }

  function statusChip(info) {
    return h(
      'span',
      {
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px',
          padding: '2px 8px',
          borderRadius: '999px',
          background: 'var(--color-fill-1)',
          border: '1px solid var(--color-line)',
          fontSize: '12px',
          color: 'var(--color-text-muted)',
          lineHeight: '18px',
          whiteSpace: 'nowrap',
          flex: 'none',
        },
      },
      h('span', {
        style: {
          width: '6px',
          height: '6px',
          borderRadius: '50%',
          background: toneColor(info.tone),
          flex: 'none',
        },
      }),
      h('span', { text: info.label }),
    )
  }

  function metaRow(items) {
    return h(
      'div',
      {
        style: {
          display: 'flex',
          flexWrap: 'wrap',
          gap: '2px 12px',
          fontSize: '12px',
          color: 'var(--color-text-muted)',
          lineHeight: '18px',
        },
      },
      items.map(([label, value]) =>
        h(
          'span',
          { style: { display: 'inline-flex', gap: '4px', whiteSpace: 'nowrap' } },
          h('span', { text: label }),
          h('span', {
            text: value,
            style: { color: 'var(--color-text)', fontVariantNumeric: 'tabular-nums' },
          }),
        ),
      ),
    )
  }

  function noteText(text) {
    return h('div', {
      text,
      style: { fontSize: '12px', color: 'var(--color-text-muted)', lineHeight: '18px' },
    })
  }

  function renderCard(el) {
    const children = []
    if (!activeSessionId) {
      children.push(noteText(tr('当前没有活动会话。打开任意会话后会显示精确生成速度。', 'No active session. Open a chat to see exact generation speed.')))
    } else {
      const tracker = activeTracker()
      const info = statusOf(tracker)
      children.push(
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'baseline', gap: '5px', minWidth: '0' } },
            h('span', {
              text: info.value != null ? formatTpsNumber(info.value) : '—',
              style: {
                fontSize: '28px',
                fontWeight: '600',
                lineHeight: '32px',
                letterSpacing: '-0.3px',
                fontVariantNumeric: 'tabular-nums',
                color: info.value != null ? 'var(--color-text)' : 'var(--color-text-muted)',
              },
            }),
            h('span', { text: 'tok/s', style: { fontSize: '12px', color: 'var(--color-text-muted)' } }),
          ),
          statusChip(info),
        ),
      )

      if (info.busy) {
        if (info.key === 'tool' && tracker && tracker.toolName) {
          children.push(noteText(tr(`正在执行工具：${tracker.toolName}`, `Running tool: ${tracker.toolName}`)))
        } else {
          children.push(noteText(tr('正在生成回答，完成后显示精确速度。', 'Generating a reply; exact speed appears when it finishes.')))
        }
      } else if (tracker && tracker.lastTurn) {
        const last = tracker.lastTurn
        const titleParts = [tr('上一轮', 'Last turn')]
        if (last.model) titleParts.push(last.model)
        children.push(noteText(titleParts.join(' · ')))
        const meta = [
          [tr('输出', 'output'), `${formatInt(last.outputTokens)} tokens`],
          [tr('解码', 'decode'), formatMs(last.streamMs)],
          [tr('首字', 'TTFT'), formatMs(last.ttftMs)],
        ]
        if (typeof last.lastStepTps === 'number') {
          meta.push([tr('末段', 'last step'), formatTps(last.lastStepTps)])
        }
        if (last.durationMs != null) {
          meta.push([tr('整轮', 'turn'), formatMs(last.durationMs)])
        }
        children.push(metaRow(meta))
      } else {
        children.push(noteText(tr('发送消息后显示精确的生成速度。', 'Send a message to see exact generation speed.')))
      }
    }
    el.replaceChildren(
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px', paddingTop: '2px' } }, children),
    )
  }

  state.settings = await loadSettings()

  try {
    cardHandle = ctx.ui.registerSessionCard({
      id: 'speed',
      order: 10,
      collapsed: false,
      mount(el, card) {
        const render = () => renderCard(el)
        listeners.add(render)
        render()
        try {
          const info = summary()
          card.setSummary(info.text, info.tone)
        } catch {
          /* summary is best-effort */
        }
        return () => listeners.delete(render)
      },
    })
    addSub(cardHandle)
  } catch {
    cardHandle = null
  }

  addSub({
    dispose() {
      syncWatchedSession('')
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      listeners.clear()
    },
  })

  try {
    addSub(
      ctx.env.onChange((nextEnv) => {
        const nextZh = localeIsZh(nextEnv && nextEnv.locale !== undefined ? nextEnv.locale : ctx.env.locale)
        if (nextZh === isZh) return
        isZh = nextZh
        emit()
        updateCard()
      }),
    )
  } catch {
    /* env change listener is best-effort */
  }

  try {
    addSub(
      ctx.settings.onChange(() => {
        void (async () => {
          state.settings = await loadSettings()
          emit()
          updateCard()
        })()
      }),
    )
  } catch {
    /* settings change listener is best-effort */
  }

  try {
    addSub(ctx.session.onEvent(onSessionEvent))
  } catch {
    /* session:read or host bridge unavailable */
  }

  try {
    const current = typeof ctx.session.getCurrent === 'function' ? await ctx.session.getCurrent() : null
    if (current && typeof current.id === 'string' && current.id) {
      activeSessionId = current.id
      syncWatchedSession(current.id)
      const tracker = ensureTracker(current.id)
      if (tracker && current.activity === 'turn') {
        tracker.busy = true
        tracker.lastEventAt = Date.now()
      }
      void loadTurns(current.id)
    }
  } catch {
    /* no active session yet */
  }

  updateCard()
  emit()
}
