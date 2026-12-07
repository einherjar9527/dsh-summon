'use strict'

/**
 * 悬浮窗渲染层：气泡式对话（人右机左）、固定布局、手动缩放。
 * 窗口尺寸由用户拖动决定，页面里的所有东西都在这块固定区域里滚动 / 伸缩。
 */

const api = window.summon

const el = {
  app: document.getElementById('app'),
  chips: document.getElementById('chips'),
  messages: document.getElementById('messages'),
  grip: document.getElementById('grip'),
  tooltip: document.getElementById('tooltip'),
  prompt: document.getElementById('prompt'),
  hint: document.getElementById('hint'),
  send: document.getElementById('send'),
  shot: document.getElementById('shot'),
  newConversation: document.getElementById('new'),
  openDshBtn: document.getElementById('open-dsh'),
  modeBtn: document.getElementById('mode'),
  pinBtn: document.getElementById('pin'),
  approval: document.getElementById('approval'),
  apTitle: document.getElementById('ap-title'),
  apDetail: document.getElementById('ap-detail'),
  apAllow: document.getElementById('ap-allow'),
  apDeny: document.getElementById('ap-deny'),
}

/** 输入区占「消息区 + 输入区」的默认比例（%）；state 初始化要用到，必须声明在最前面。 */
const DEFAULT_INPUT_RATIO = 20
/** 输入框最小高度：一行字的高度，空输入时不再留白。 */
const MIN_INPUT_HEIGHT = 26

let hintTimer = null
let hintClearTimer = null

/**
 * 底部状态提示：带淡入淡出。
 * transientMs > 0 时到点自动淡出；不传则一直显示（用于「生成中…」这种持续状态）。
 */
function setHint(text, transientMs = 0) {
  if (hintTimer) {
    clearTimeout(hintTimer)
    hintTimer = null
  }
  clearTimeout(hintClearTimer)
  if (!text) {
    fadeOutHint()
    return
  }
  el.hint.textContent = text
  el.hint.classList.add('show')
  if (transientMs > 0) hintTimer = setTimeout(fadeOutHint, transientMs)
}

function fadeOutHint() {
  if (hintTimer) {
    clearTimeout(hintTimer)
    hintTimer = null
  }
  el.hint.classList.remove('show')
  clearTimeout(hintClearTimer)
  hintClearTimer = setTimeout(() => {
    if (!el.hint.classList.contains('show')) el.hint.textContent = ''
  }, 240)
}

const state = {
  approvalToken: null,
  ephemeral: true,
  pinned: false,
  streaming: false,
  requestId: null,
  failed: false,
  context: null,
  permissions: { accessibility: null, screen: 'unknown' },
  wantsScreenshot: false,
  streamAnswer: '',
  streamReasoning: '',
  lastAssistant: null,
  lastAnswerText: '',
  conversationId: null,
  inputRatio: DEFAULT_INPUT_RATIO,
  /** 输入框允许的最大高度（由比例或拖动决定） */
  inputCapPx: 0,
  /** true = 用户拖过分隔线，高度固定；false = 高度贴合内容 */
  manualInput: false,
  stickToBottom: true,
}

/* ------------------------------------------------------------------ *
 * 迷你 Markdown
 * ------------------------------------------------------------------ */

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }
const escapeHtml = (text) => String(text).replace(/[&<>"]/g, (char) => ESCAPES[char])

function renderInline(text) {
  let out = escapeHtml(text)
  out = out.replace(/`([^`\n]+)`/g, '<code>$1</code>')
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  out = out.replace(
    /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2" target="_blank" rel="noreferrer">$1</a>',
  )
  return out
}

function renderTextBlock(value) {
  const html = []
  let list = null
  const flushList = () => {
    if (list) {
      html.push(`<${list.type}>${list.items.join('')}</${list.type}>`)
      list = null
    }
  }
  let paragraph = []
  const flushParagraph = () => {
    if (paragraph.length > 0) {
      html.push(`<p>${renderInline(paragraph.join(' '))}</p>`)
      paragraph = []
    }
  }

  for (const raw of value.split('\n')) {
    const line = raw.trimEnd()
    if (!line.trim()) {
      flushParagraph()
      flushList()
      continue
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/)
    if (heading) {
      flushParagraph()
      flushList()
      html.push(`<h3>${renderInline(heading[2])}</h3>`)
      continue
    }
    const bullet = line.match(/^\s*[-*+]\s+(.*)$/)
    const numbered = line.match(/^\s*(\d{1,2})[.)]\s+(.*)$/)
    if (bullet || numbered) {
      flushParagraph()
      const type = numbered ? 'ol' : 'ul'
      if (list && list.type !== type) flushList()
      if (!list) list = { type, items: [] }
      list.items.push(`<li>${renderInline(numbered ? numbered[2] : bullet[1])}</li>`)
      continue
    }
    flushList()
    paragraph.push(line)
  }
  flushParagraph()
  flushList()
  return html.join('')
}

function renderMarkdown(source) {
  const parts = []
  const fence = /```([\w+-]*)\n?([\s\S]*?)```/g
  let cursor = 0
  let match
  while ((match = fence.exec(source)) !== null) {
    if (match.index > cursor) parts.push({ type: 'text', value: source.slice(cursor, match.index) })
    parts.push({ type: 'code', value: match[2] })
    cursor = match.index + match[0].length
  }
  const rest = source.slice(cursor)
  const dangling = rest.indexOf('```')
  if (dangling >= 0) {
    if (dangling > 0) parts.push({ type: 'text', value: rest.slice(0, dangling) })
    parts.push({ type: 'code', value: rest.slice(dangling + 3).replace(/^[\w+-]*\n?/, '') })
  } else if (rest) {
    parts.push({ type: 'text', value: rest })
  }

  return parts
    .map((part) =>
      part.type === 'code'
        ? `<pre><code>${escapeHtml(part.value)}</code></pre>`
        : renderTextBlock(part.value),
    )
    .join('')
}

/* ------------------------------------------------------------------ *
 * 悬浮提示（自绘，避免原生 title 在无边框窗口里延迟/无样式）
 * ------------------------------------------------------------------ */

let tipTimer = null
let tipTarget = null

function placeTooltip(target) {
  const text = target.getAttribute('data-tip')
  if (!text || !el.tooltip) return
  el.tooltip.textContent = text
  el.tooltip.hidden = false
  el.tooltip.classList.remove('show')

  const rect = target.getBoundingClientRect()
  const tip = el.tooltip.getBoundingClientRect()
  let left = rect.left + rect.width / 2 - tip.width / 2
  left = Math.max(8, Math.min(window.innerWidth - tip.width - 8, left))
  let top = rect.top - tip.height - 6
  if (top < 6) top = rect.bottom + 6
  el.tooltip.style.left = `${Math.round(left)}px`
  el.tooltip.style.top = `${Math.round(top)}px`
  requestAnimationFrame(() => el.tooltip.classList.add('show'))
}

function hideTooltip() {
  if (tipTimer) {
    clearTimeout(tipTimer)
    tipTimer = null
  }
  tipTarget = null
  if (!el.tooltip) return
  el.tooltip.classList.remove('show')
  setTimeout(() => {
    if (!el.tooltip.classList.contains('show')) el.tooltip.hidden = true
  }, 130)
}

document.addEventListener('mouseover', (event) => {
  const target = event.target?.closest?.('[data-tip]')
  if (!target || !target.getAttribute('data-tip')) return
  if (target === tipTarget) return
  tipTarget = target
  if (tipTimer) clearTimeout(tipTimer)
  tipTimer = setTimeout(() => {
    if (tipTarget === target) placeTooltip(target)
  }, 250)
})

document.addEventListener('mouseout', (event) => {
  const target = event.target?.closest?.('[data-tip]')
  if (!target) return
  if (event.relatedTarget && target.contains(event.relatedTarget)) return
  hideTooltip()
})

/* ------------------------------------------------------------------ *
 * 主题：跟随 DSH 当前主题
 * ------------------------------------------------------------------ */

const THEME_VARS = {
  bg: '--bg',
  bgSoft: '--bg-soft',
  ink: '--ink',
  muted: '--muted',
  line: '--line',
  accent: '--accent',
  danger: '--danger',
}

function applyTheme(palette) {
  if (!palette) return
  const root = document.documentElement
  for (const [key, cssVar] of Object.entries(THEME_VARS)) {
    const value = palette[key]
    if (typeof value === 'string' && value.trim()) root.style.setProperty(cssVar, value.trim())
  }
  const light = palette.mode === 'light'
  root.style.colorScheme = light ? 'light' : 'dark'
  root.dataset.mode = light ? 'light' : 'dark'
}

api.on('theme:apply', (payload) => applyTheme(payload?.palette))

/* ------------------------------------------------------------------ *
 * 气泡
 * ------------------------------------------------------------------ */

function scrollToBottom(force = false) {
  if (force || state.stickToBottom) el.messages.scrollTop = el.messages.scrollHeight
}

el.messages.addEventListener('scroll', () => {
  const distance = el.messages.scrollHeight - el.messages.scrollTop - el.messages.clientHeight
  state.stickToBottom = distance < 40
})

function createBubble(role, text) {
  const row = document.createElement('div')
  row.className = `msg ${role}`
  const bubble = document.createElement('div')
  bubble.className = 'bubble'
  bubble.innerHTML = role === 'assistant' ? renderMarkdown(text) : escapeHtml(text)
  row.appendChild(bubble)
  el.messages.appendChild(row)
  scrollToBottom()
  return row
}

function appendUser(text) {
  createBubble('user', text)
}

function appendAssistant() {
  const row = createBubble('assistant', '')
  state.lastAssistant = row.querySelector('.bubble')
  return state.lastAssistant
}

function paintStreaming() {
  const bubble = state.lastAssistant
  if (!bubble) return
  const pieces = []
  if (state.streamReasoning) pieces.push(`<div class="reasoning">${escapeHtml(state.streamReasoning)}</div>`)
  if (state.streamAnswer) {
    const body = renderMarkdown(state.streamAnswer)
    pieces.push(state.streaming ? `<div class="caret">${body}</div>` : body)
  }
  bubble.innerHTML = pieces.join('')
  scrollToBottom()
}

function finishAssistant(text, isError = false) {
  if (!state.lastAssistant) appendAssistant()
  state.lastAssistant.classList.toggle('error', isError)
  state.lastAssistant.innerHTML =
    (state.streamReasoning ? `<div class="reasoning">${escapeHtml(state.streamReasoning)}</div>` : '') +
    (text ? renderMarkdown(text) : '<p>（没有内容）</p>')
  state.lastAnswerText = text
  scrollToBottom()
}

function clearMessages() {
  el.messages.innerHTML = ''
  state.lastAssistant = null
  state.streamAnswer = ''
  state.streamReasoning = ''
  state.lastAnswerText = ''
  state.requestId = null
  state.streaming = false
  state.failed = false
  state.stickToBottom = true
}

/* ------------------------------------------------------------------ *
 * 顶栏提示与按钮
 * ------------------------------------------------------------------ */

function paintChips() {
  const chips = []
  if (state.context?.clipboard) {
    chips.push(`剪贴板：${state.context.clipboard.replace(/\s+/g, ' ').slice(0, 40)}`)
  }
  if (state.context?.screenshot) chips.push('已附带截图')

  el.chips.innerHTML = chips.map((text) => `<span class="chip">${escapeHtml(text)}</span>`).join('')
}

function paintToggles() {
  // 闪电 = 临时（不留痕，强调色），书签 = 记忆（留档，常规灰）
  el.modeBtn.classList.toggle('ephemeral', state.ephemeral)
  el.modeBtn.classList.toggle('memory', !state.ephemeral)
  el.modeBtn.setAttribute(
    'data-tip',
    state.ephemeral ? '临时会话：不记录上下文，也不进历史' : '记忆会话：下次打开保留这次对话',
  )
  el.modeBtn.setAttribute('aria-label', state.ephemeral ? '临时会话' : '记忆会话')
  el.pinBtn.classList.toggle('on', state.pinned)
  el.pinBtn.setAttribute('data-tip', state.pinned ? '已钉住：失焦也不收起（点击取消）' : '钉住：失焦也不收起窗口')
}

function paintButtons() {
  // 生成中：发送键变成中断键（不置灰，随时可点）
  el.send.classList.toggle('stop', state.streaming)
  el.send.setAttribute('data-tip', state.streaming ? '中断这次生成' : '发送（Enter）')
  el.send.setAttribute('aria-label', state.streaming ? '中断' : '发送')
  el.send.disabled = false
  el.shot.disabled = state.streaming
  // 常驻提示已去掉；这里只维护「生成中…」，其余提示各自带计时器
  if (state.streaming) setHint('生成中…')
  else if (el.hint.textContent === '生成中…') fadeOutHint()
  // 平时不占位；只有在出错时才提示可以回车重试
  el.prompt.placeholder = state.failed ? '按 Enter 重试，或改写问题' : ''
}

/** 输入框高度上限：窗口 45% 与「比例 × 可用高度」取小。 */
function computeInputCap(ratioPercent) {
  const messages = el.messages.getBoundingClientRect().height
  const prompt = el.prompt.getBoundingClientRect().height
  const available = messages + prompt
  const percent = Number(ratioPercent)
  const ratio = (Number.isFinite(percent) ? Math.min(50, Math.max(10, percent)) : DEFAULT_INPUT_RATIO) / 100
  const byRatio = available > 0 ? Math.round(available * ratio) : maxInputHeight()
  return Math.max(MIN_INPUT_HEIGHT, Math.min(maxInputHeight(), byRatio))
}

/**
 * 打开时决定输入框高度：
 *  - 拖过分隔线（配置里有 inputHeight）→ 固定用那个高度
 *  - 没拖过 → 贴合内容，上限是比例算出来的高度
 */
function applyInitialInputHeight(remembered, ratioPercent) {
  state.inputCapPx = computeInputCap(ratioPercent)
  const saved = Number(remembered)
  if (Number.isFinite(saved) && saved > 0) {
    state.manualInput = true
    el.prompt.style.height = `${Math.round(Math.min(maxInputHeight(), Math.max(MIN_INPUT_HEIGHT, saved)))}px`
    state.inputCapPx = Math.max(state.inputCapPx, Number(el.prompt.style.height.replace('px', '')) || 0)
    return
  }
  state.manualInput = false
  fitInputHeight()
}

/** 贴合内容：内容多高就多高，但不超过上限、不低于一行。 */
function fitInputHeight() {
  if (state.manualInput) return
  el.prompt.style.height = 'auto'
  const content = el.prompt.scrollHeight
  const next = Math.max(MIN_INPUT_HEIGHT, Math.min(state.inputCapPx || maxInputHeight(), content))
  el.prompt.style.height = `${Math.round(next)}px`
}

/** 输入框高度由用户手动拖动决定，这里只负责字号。 */
function applyInputFont(size) {
  const value = Number(size)
  if (!Number.isFinite(value)) return
  const clamped = Math.min(20, Math.max(11, Math.round(value)))
  document.documentElement.style.setProperty('--input-font', `${clamped}px`)
}

/* ------------------------------------------------------------------ *
 * 发送与流式接收
 * ------------------------------------------------------------------ */

async function send() {
  const prompt = el.prompt.value.trim()
  if (!prompt || state.streaming) return

  // 发送后立刻清空输入框
  el.prompt.value = ''
  fitInputHeight()

  appendUser(prompt)
  state.streaming = true
  state.failed = false
  state.streamAnswer = ''
  state.streamReasoning = ''
  state.requestId = null
  appendAssistant()
  paintStreaming()
  paintButtons()

  const result = await api.ask({ prompt, withScreenshot: false })
  if (!result?.ok) {
    state.streaming = false
    state.failed = true
    finishAssistant(result?.reason === 'empty' ? '' : '发送失败', true)
    paintButtons()
    return
  }
  state.requestId = result.id
}

api.on('overlay:open', (payload) => {
  if (state.approvalToken) hideApproval()
  clearMessages()
  state.context = payload.context ?? null
  state.permissions = payload.permissions ?? state.permissions
  state.ephemeral = payload.ephemeral !== false
  state.pinned = Boolean(payload.pinned)
  if (typeof payload.config?.inputRatio === 'number') state.inputRatio = payload.config.inputRatio
  state.conversationId = payload.conversationId ?? null
  el.prompt.value = ''
  el.prompt.disabled = false
  applyInputFont(payload.config?.inputFontSize)
  paintChips()
  paintToggles()
  paintButtons()
  requestAnimationFrame(() =>
    applyInitialInputHeight(payload.config?.inputHeight, payload.config?.inputRatio),
  )
  setTimeout(() => el.prompt.focus(), 20)
})

api.on('overlay:reset', () => {
  hideTooltip()
  state.streaming = false
  state.requestId = null
})

api.on('overlay:new-conversation', (payload) => {
  clearMessages()
  state.context = null
  state.conversationId = payload?.conversationId ?? null
  paintChips()
})

api.on('overlay:config', (payload) => {
  if (payload?.hotkey) el.hint.title = `热键：${payload.hotkey}`
})

api.on('stream:delta', (payload) => {
  if (payload.id && state.requestId && payload.id !== state.requestId) return
  if (payload.channel === 'reasoning') state.streamReasoning += payload.text
  else state.streamAnswer += payload.text
  paintStreaming()
})

api.on('stream:done', (payload) => {
  if (payload.id && state.requestId && payload.id !== state.requestId) return
  state.streaming = false
  state.requestId = null
  const aborted = Boolean(payload.aborted)
  const text = aborted
    ? state.streamAnswer
      ? `${state.streamAnswer}\n\n（已中断）`
      : '（已中断）'
    : state.streamAnswer
  finishAssistant(text)
  if (aborted) setHint('已中断', 2000)
  paintButtons()
})

api.on('stream:error', (payload) => {
  if (payload.id && state.requestId && payload.id !== state.requestId) return
  state.streaming = false
  state.requestId = null
  state.failed = true
  const detail = payload.message || '未知错误'
  state.streamAnswer = `**出错了**：${detail}`
  finishAssistant(state.streamAnswer, true)
  paintButtons()
})

api.on('stream:notice', (payload) => {
  setHint(payload?.message || '提示', 4000)
})

/* ------------------------------------------------------------------ *
 * 审批
 * ------------------------------------------------------------------ */

function showApproval(payload) {
  state.approvalToken = payload.token
  el.apTitle.textContent = payload.title || '需要确认'
  el.apDetail.textContent = payload.detail || ''
  el.apDetail.hidden = !payload.detail
  el.approval.classList.add('show')
  el.prompt.disabled = true
}

function hideApproval() {
  state.approvalToken = null
  el.approval.classList.remove('show')
  el.prompt.disabled = false
  el.prompt.focus()
}

async function answerApproval(allowed) {
  const token = state.approvalToken
  if (!token) return
  hideApproval()
  setHint(allowed ? '已允许，正在执行…' : '已拒绝', 3000)
  await api.approve(token, allowed)
}

// 再按一次热键：助手已经截好屏，这里把状态和提示补上
api.on('overlay:screenshot', (payload) => {
  if (!state.context) state.context = {}
  state.context.screenshot = true
  paintChips()
  setHint(payload?.region ? '已框选截图，这次提问会带上它' : '已截屏，这次提问会带上屏幕内容', 3000)
})

api.on('overlay:screenshot-cleared', () => {
  if (state.context) state.context.screenshot = false
  paintChips()
})

api.on('overlay:notice', (payload) => {
  setHint(payload?.message || '提示', 3000)
})

// 宿主每次切换都会回传真实状态：界面永远以它为准
api.on('overlay:state', (payload) => {
  let changed = false
  if (typeof payload?.ephemeral === 'boolean' && payload.ephemeral !== state.ephemeral) {
    state.ephemeral = payload.ephemeral
    changed = true
  }
  if (typeof payload?.pinned === 'boolean' && payload.pinned !== state.pinned) {
    state.pinned = payload.pinned
    changed = true
  }
  if (changed) paintToggles()
})

api.on('approval:request', (payload) => {
  if (payload?.token) showApproval(payload)
})

el.apAllow.addEventListener('click', () => void answerApproval(true))
el.apDeny.addEventListener('click', () => void answerApproval(false))

/* ------------------------------------------------------------------ *
 * 历史（不再有手动列表：记忆模式打开时自动恢复最近一段）
 * ------------------------------------------------------------------ */

api.on('history:opened', (payload) => {
  if (payload?.missing) return
  const turns = payload?.turns ?? []
  state.conversationId = payload?.conversationId ?? state.conversationId
  if (turns.length === 0) return
  clearMessages()
  for (const turn of turns) {
    if (turn.q) appendUser(turn.q)
    if (turn.a) createBubble('assistant', turn.a)
  }
  state.lastAnswerText = turns[turns.length - 1]?.a ?? ''
  setHint('接着上次的对话（点「临时」可开始新的）', 4000)
  paintButtons()
  setTimeout(paintButtons, 4000)
})

/* ------------------------------------------------------------------ *
 * 交互
 * ------------------------------------------------------------------ */

// 拖动分隔线调整输入框高度（不是拖文本框右下角）
const maxInputHeight = () => Math.round(window.innerHeight * 0.45)

el.grip.addEventListener('mousedown', (event) => {
  event.preventDefault()
  const startY = event.clientY
  const startHeight = el.prompt.getBoundingClientRect().height
  el.grip.classList.add('dragging')
  document.body.style.cursor = 'ns-resize'
  document.body.style.userSelect = 'none'

  const onMove = (moveEvent) => {
    state.manualInput = true
    const next = Math.min(
      maxInputHeight(),
      Math.max(MIN_INPUT_HEIGHT, startHeight + (startY - moveEvent.clientY)),
    )
    state.inputCapPx = Math.round(next)
    el.prompt.style.height = `${Math.round(next)}px`
  }
  const onUp = () => {
    el.grip.classList.remove('dragging')
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    window.removeEventListener('mousemove', onMove)
    window.removeEventListener('mouseup', onUp)
    // 记住这次拖到的高度
    void api.setInputHeight(Math.round(el.prompt.getBoundingClientRect().height))
  }
  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', onUp)
})

el.prompt.addEventListener('input', () => fitInputHeight())

el.prompt.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    void send()
  }
})

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault()
    void api.hide()
    return
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'c' && state.lastAnswerText) {
    const selection = window.getSelection()?.toString()
    if (!selection) {
      event.preventDefault()
      void api.copy(state.lastAnswerText)
      setHint('已复制最后一条回答', 1500)
    }
  }
})

el.send.addEventListener('click', () => {
  if (state.streaming) {
    void api.cancel()
    setHint('正在中断…', 2000)
    return
  }
  void send()
})

el.shot.addEventListener('click', () => {
  // 交给系统框选：自己拖一个区域，Esc 取消
  void api.captureRegion()
})

el.openDshBtn.addEventListener('click', async () => {
  await api.openInDsh()
  setHint('正在把这段对话带进 DSH…', 3000)
})

el.modeBtn.addEventListener('click', async () => {
  // 先按预期翻一下，点击立刻有反馈；再用宿主回传的真实状态校准
  state.ephemeral = !state.ephemeral
  paintToggles()
  const next = await api.setEphemeral(state.ephemeral)
  if (typeof next?.ephemeral === 'boolean') state.ephemeral = next.ephemeral
  state.context = null
  paintChips()
  paintToggles()
  setHint(state.ephemeral ? '已切到临时会话，上下文不保留' : '已切到记忆会话，下次打开接着聊', 3000)
})

el.pinBtn.addEventListener('click', async () => {
  state.pinned = !state.pinned
  paintToggles()
  const next = await api.setPin(state.pinned)
  if (typeof next?.pinned === 'boolean') state.pinned = next.pinned
  paintToggles()
  setHint(state.pinned ? '已钉住，点别处也不会收起' : '已取消钉住', 3000)
})

el.newConversation.addEventListener('click', async () => {
  await api.newConversation()
  setHint('已开始新对话', 1800)
})

paintToggles()
paintButtons()
applyInputFont(13)
requestAnimationFrame(() => applyInitialInputHeight(0, DEFAULT_INPUT_RATIO))
