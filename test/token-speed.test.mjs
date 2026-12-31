import assert from 'node:assert/strict'
import { test } from 'node:test'
import { activate, extractTurnStats } from '../dist/index.js'

class FakeText {
  constructor(value) {
    this.nodeType = 3
    this.textContent = String(value)
  }
}

class FakeElement {
  constructor(tag) {
    this.nodeType = 1
    this.tagName = tag.toUpperCase()
    this.children = []
    this.attributes = {}
    this.style = {}
    this.className = ''
    this.listeners = {}
    this.disabled = false
    this._text = ''
  }
  set textContent(value) {
    this._text = String(value)
    this.children = []
  }
  get textContent() {
    return this._text + this.children.map((child) => child.textContent || '').join('')
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node === undefined || node === null) continue
      if (typeof node === 'string') this.children.push(new FakeText(node))
      else this.children.push(node)
    }
  }
  replaceChildren(...nodes) {
    this.children = []
    this._text = ''
    this.append(...nodes)
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value)
  }
  addEventListener(type, listener) {
    ;(this.listeners[type] ||= []).push(listener)
  }
  removeEventListener() {}
  findAll(predicate, out = []) {
    if (predicate(this)) out.push(this)
    for (const child of this.children) if (child instanceof FakeElement) child.findAll(predicate, out)
    return out
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function makeTurn({
  id = 't_1',
  endedAt = '2026-12-31T07:35:38.365Z',
  output = 374,
  streamMs = 1465,
  ttftMs = 3748,
  model = 'kimi-k3.2-flash',
  text = '你好，世界 world',
} = {}) {
  return {
    turn_id: id,
    ordinal: 1,
    status: 'ended',
    started_at: endedAt,
    ended_at: endedAt,
    duration_ms: streamMs + ttftMs,
    usage: { output },
    items: [
      {
        type: 'assistant_message',
        step_index: 1,
        text,
        debug: {
          usage: { output },
          timing: { stream_ms: streamMs, first_token_ms: ttftMs },
          model,
        },
      },
    ],
  }
}

function createHarness({
  turns = [],
  current = { id: 's1' },
  settings = {},
} = {}) {
  globalThis.document = {
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createTextNode: (value) => new FakeText(value),
  }

  const pages = new Map()
  const cards = new Map()
  const cardSummaries = []
  const settingsListeners = []
  const envListeners = []
  const subscriptions = []
  const listTurnsCalls = []
  const eventEntries = []
  let turnsSource = turns
  let currentSource = current
  let currentSettings = { idleSummary: true, ...settings }

  const ctx = {
    env: {
      locale: 'zh-CN',
      onChange(cb) {
        envListeners.push(cb)
        return { dispose() {} }
      },
    },
    subscriptions,
    settings: {
      async get() {
        return { ...currentSettings }
      },
      set() {},
      onChange(cb) {
        settingsListeners.push(cb)
        return { dispose() {} }
      },
    },
    session: {
      async getCurrent() {
        return typeof currentSource === 'function' ? currentSource() : currentSource
      },
      async listTurns(opts) {
        listTurnsCalls.push(opts)
        const value = typeof turnsSource === 'function' ? turnsSource(opts) : turnsSource
        if (value instanceof Error) throw value
        return value
      },
      onEvent(sessionIdOrCb, maybeCb) {
        const hasSessionId = typeof sessionIdOrCb === 'string'
        const cb = hasSessionId ? maybeCb : sessionIdOrCb
        if (typeof cb !== 'function') throw new TypeError('onEvent requires a callback')
        const entry = { cb, sessionId: hasSessionId ? sessionIdOrCb : '' }
        eventEntries.push(entry)
        return {
          dispose() {
            const index = eventEntries.indexOf(entry)
            if (index >= 0) eventEntries.splice(index, 1)
          },
        }
      },
    },
    ui: {
      registerSessionCard(def) {
        cards.set(def.id, def)
        return {
          setSummary(text, tone) {
            cardSummaries.push({ text, tone })
          },
          dispose() {},
        }
      },
      registerPage(def) {
        pages.set(def.id, def)
        return { dispose() {} }
      },
    },
  }

  return {
    ctx,
    pages,
    cards,
    cardSummaries,
    subscriptions,
    listTurnsCalls,
    fire(ev) {
      const called = new Set()
      for (const entry of [...eventEntries]) {
        if (entry.sessionId && ev && ev.sessionId && entry.sessionId !== ev.sessionId) continue
        if (called.has(entry.cb)) continue
        called.add(entry.cb)
        entry.cb(ev)
      }
    },
    setSettings(next) {
      currentSettings = { ...currentSettings, ...next }
      for (const listener of settingsListeners) listener({ ...currentSettings })
    },
    setTurns(next) {
      turnsSource = next
    },
    setCurrent(next) {
      currentSource = next
    },
    emitLocale(locale) {
      for (const listener of envListeners) listener({ locale })
    },
    hasEventHandler: () => eventEntries.length > 0,
    watchedSessions: () => eventEntries.filter((entry) => entry.sessionId).map((entry) => entry.sessionId),
  }
}

async function disposeHarness(harness) {
  if (harness.hasEventHandler()) harness.fire({ type: 'noop' })
  for (const item of harness.subscriptions) item.dispose?.()
}

test('extractTurnStats aggregates weighted speed across multi-step turns', () => {
  const turn = {
    turn_id: 't_multi',
    status: 'ended',
    started_at: '2026-12-31T07:31:39.903Z',
    ended_at: '2026-12-31T07:35:38.365Z',
    duration_ms: 238465,
    usage: { output: 1331 },
    items: [
      {
        type: 'tool_call',
        step_index: 1,
        debug: { usage: { output: 243 }, timing: { stream_ms: 1000, first_token_ms: 1000 }, model: 'kimi-k3.2-flash' },
      },
      {
        type: 'tool_call',
        step_index: 2,
        debug: { usage: { output: 714 }, timing: { stream_ms: 2000, first_token_ms: 800 }, model: 'kimi-k3.2-flash' },
      },
      { type: 'reasoning', step_index: 3, text: '先思考一下' },
      {
        type: 'assistant_message',
        step_index: 3,
        text: '这是最终回答',
        debug: { usage: { output: 374 }, timing: { stream_ms: 1465, first_token_ms: 3748 }, model: 'kimi-k3.2-flash' },
      },
    ],
  }
  const stats = extractTurnStats(turn)
  assert.equal(stats.turnId, 't_multi')
  assert.equal(stats.outputTokens, 1331)
  assert.equal(stats.steps, 3)
  assert.equal(stats.ttftMs, 1000)
  assert.equal(stats.streamMs, 4465)
  assert.equal(stats.model, 'kimi-k3.2-flash')
  assert.ok(Math.abs(stats.tps - 1331 / 4.465) < 1e-9)
  assert.ok(Math.abs(stats.lastStepTps - 374 / 1.465) < 1e-9)
  assert.equal(stats.endedAt, '2026-12-31T07:35:38.365Z')
})

test('extractTurnStats filters impossible timing outliers but keeps short real bursts', () => {
  assert.equal(extractTurnStats({ items: [] }), null)
  assert.equal(extractTurnStats({ items: [{ type: 'assistant_message', text: 'hi' }] }), null)

  const outlier = extractTurnStats(makeTurn({ output: 301, streamMs: 15, ttftMs: 12724 }))
  assert.equal(outlier.outputTokens, 301)
  assert.equal(outlier.tps, null)
  assert.equal(outlier.lastStepTps, null)
  assert.equal(outlier.streamMs, 15)

  const burst = extractTurnStats(makeTurn({ output: 23, streamMs: 49, ttftMs: 8335 }))
  assert.ok(Math.abs(burst.tps - 23 / 0.049) < 1e-9)
  assert.ok(Math.abs(burst.lastStepTps - 23 / 0.049) < 1e-9)

  const noUsage = {
    items: [
      {
        type: 'assistant_message',
        step_index: 1,
        text: 'abc',
        debug: { usage: { output: 10 }, timing: { stream_ms: 500, first_token_ms: 100 } },
      },
    ],
  }
  const fallback = extractTurnStats(noUsage)
  assert.equal(fallback.outputTokens, 10)
  assert.equal(fallback.tps, 20)
})

test('activation registers only the session card and hydrates the last exact turn', async () => {
  const first = makeTurn({ id: 't_old', output: 300, streamMs: 1500, endedAt: '2026-12-31T07:00:00.000Z' })
  const last = makeTurn({ id: 't_last', output: 374, streamMs: 1465, endedAt: '2026-12-31T07:35:38.365Z' })
  const harness = createHarness({ turns: [first, last] })
  await activate(harness.ctx)
  await tick()
  await tick()
  await tick()

  assert.equal(harness.pages.size, 0, 'no dedicated page is registered')
  assert.equal(harness.listTurnsCalls.at(-1).sessionId, 's1')
  assert.deepEqual(harness.watchedSessions(), ['s1'])
  assert.equal(harness.cardSummaries.at(-1).text, '255 tok/s')
  assert.equal(harness.cardSummaries.at(-1).tone, 'neutral')

  const cardEl = new FakeElement('div')
  harness.cards.get('speed').mount(cardEl, { setSummary() {} })
  const text = cardEl.textContent
  assert.match(text, /255/)
  assert.match(text, /tok\/s/)
  assert.match(text, /上一轮 · kimi-k3\.2-flash/)
  assert.match(text, /输出/)
  assert.match(text, /374 tokens/)
  assert.match(text, /解码/)
  assert.match(text, /首字/)

  await disposeHarness(harness)
})

test('busy state shows generating without estimates, then settles on exact speed after turn.end', async () => {
  const harness = createHarness({ turns: [] })
  await activate(harness.ctx)
  await tick()
  await tick()

  const cardEl = new FakeElement('div')
  harness.cards.get('speed').mount(cardEl, { setSummary() {} })
  assert.match(cardEl.textContent, /发送消息后显示精确的生成速度/)

  harness.fire({ type: 'turn.start', sessionId: 's1', turnId: 't_live', data: { turnId: 't_live' } })
  harness.fire({ type: 'message.delta', sessionId: 's1', agentId: 'main', delta: 'streamed text that must not be estimated' })
  harness.fire({ type: 'thinking.delta', sessionId: 's1', agentId: 'main', delta: 'reasoning text' })
  assert.equal(harness.cardSummaries.at(-1).text, '生成中…')
  assert.equal(harness.cardSummaries.at(-1).tone, 'info')
  assert.match(cardEl.textContent, /生成中/)
  assert.match(cardEl.textContent, /完成后显示精确速度/)
  assert.doesNotMatch(cardEl.textContent, /\d+ tok\/s/, 'no estimated speed while streaming')

  harness.fire({ type: 'tool.call', sessionId: 's1', agentId: 'main', toolCallId: 'c1', toolName: 'Bash', status: 'started' })
  assert.equal(harness.cardSummaries.at(-1).text, '工具执行中')
  assert.match(cardEl.textContent, /正在执行工具：Bash/)

  harness.fire({ type: 'tool.call', sessionId: 's1', agentId: 'main', toolCallId: 'c1', toolName: 'Bash', status: 'completed' })
  harness.fire({ type: 'message.delta', sessionId: 's1', agentId: 'other', delta: 'subagent text' })
  assert.equal(harness.cardSummaries.at(-1).text, '生成中…')

  const exactTurn = makeTurn({ id: 't_live', output: 600, streamMs: 2000, ttftMs: 500 })
  harness.setTurns([exactTurn])
  harness.fire({ type: 'turn.end', sessionId: 's1' })
  assert.equal(harness.cardSummaries.at(-1).text, '空闲')
  await tick()
  await tick()
  await tick()
  assert.equal(harness.cardSummaries.at(-1).text, '300 tok/s')
  assert.equal(harness.cardSummaries.at(-1).tone, 'neutral')
  assert.match(cardEl.textContent, /上一轮 · kimi-k3\.2-flash/)
  assert.match(cardEl.textContent, /600 tokens/)
  assert.match(cardEl.textContent, /2\.00 s/)

  await disposeHarness(harness)
})

test('session activation switches data, listTurns failures stay idle, and idleSummary can be turned off', async () => {
  const turnsBySession = (opts) => {
    if (opts.sessionId === 's1') return [makeTurn({ id: 't_s1', output: 400, streamMs: 2000, endedAt: '2026-12-31T07:00:00.000Z' })]
    if (opts.sessionId === 's2') return [makeTurn({ id: 't_s2', output: 800, streamMs: 2000, endedAt: '2026-12-31T07:10:00.000Z' })]
    return new Error('no turns for session')
  }
  const harness = createHarness({ turns: turnsBySession })
  await activate(harness.ctx)
  await tick()
  await tick()

  assert.equal(harness.cardSummaries.at(-1).text, '200 tok/s')
  assert.deepEqual(harness.watchedSessions(), ['s1'])

  harness.fire({ type: 'session.activated', sessionId: 's2' })
  await tick()
  await tick()
  assert.equal(harness.cardSummaries.at(-1).text, '400 tok/s')
  assert.deepEqual(harness.watchedSessions(), ['s2'])

  harness.setSettings({ idleSummary: false })
  await tick()
  assert.equal(harness.cardSummaries.at(-1).text, '空闲')
  harness.setSettings({ idleSummary: true })
  await tick()
  assert.equal(harness.cardSummaries.at(-1).text, '400 tok/s')

  harness.fire({ type: 'session.activated', sessionId: 's3' })
  await tick()
  await tick()
  assert.equal(harness.cardSummaries.at(-1).text, '空闲')
  assert.deepEqual(harness.watchedSessions(), ['s3'])

  harness.emitLocale('en-US')
  await tick()
  const cardEl = new FakeElement('div')
  harness.cards.get('speed').mount(cardEl, { setSummary() {} })
  assert.match(cardEl.textContent, /Send a message to see exact generation speed/)
  assert.equal(harness.cardSummaries.at(-1).text, 'Idle')

  harness.fire({ type: 'session.activated', sessionId: '' })
  await tick()
  assert.equal(harness.cardSummaries.at(-1).text, '—')
  assert.deepEqual(harness.watchedSessions(), [])

  await disposeHarness(harness)
})
