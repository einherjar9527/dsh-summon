/**
 * dsh-summon —— 宿主半边
 *
 * 一个常驻的「随时唤出」AI 助手：Electron 悬浮窗负责热键、输入和展示，
 * 本插件负责把它接到 DeepSeek Harness 上——复用当前默认模型、凭据和图片附件能力，
 * 不需要额外配置 API Key。
 *
 * 结构：
 *   lib/index.js        本文件：Cordis 插件入口，守护助手进程并把模型流转发过去
 *   lib/electron.js     Electron 二进制定位与按需下载
 *   runtime/overlay/    助手进程（Electron）：热键、悬浮窗、上下文采集
 *
 * 传输（不对称，这是刻意的）：
 *   助手 → 宿主：子进程 stdout 按行 JSON，行首带 `dsh-summon:` 前缀
 *   宿主 → 助手：POST 到助手自己起的 127.0.0.1 端口（一次性 token 鉴权）
 * 反方向不走 stdin，因为 Electron 主进程在 Windows 上收不到 piped stdin（electron#4218）。
 */

import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { ensureElectron } from './electron.js'
import { NEEDS_APPROVAL, TOOL_SCHEMAS, executeTool, toolLabel } from './tools.js'

/** 输入区占分割区域的高度百分比，限制在 10–50。 */
function normalizeRatio(value) {
  const ratio = Number(value)
  if (!Number.isFinite(ratio)) return 20
  return Math.min(50, Math.max(10, Math.round(ratio)))
}

/** 输入框字号限制在 11–20px，越界就拉回边界。 */
function normalizeFontSize(value) {
  const size = Number(value)
  if (!Number.isFinite(size)) return 13
  return Math.min(20, Math.max(11, Math.round(size)))
}

/** Cordis 插件名。 */
export const name = 'dsh-summon'

/** 硬依赖：流式模型调用与图片附件。 */
export const inject = ['llm', 'attachments']

/**
 * 设置页里的配置项。用 DSH 自己的 schemastery 描述，插件管理器会据此自动生成表单。
 * 万一这个裸导入解析不到（插件是本地目录链进来的），就退化成没有 schema：
 * 功能照跑，只是设置页看不到表单项。
 */
let ConfigSchema
try {
  const schemastery = await import('@deepseek-ai/schemastery')
  const z = schemastery.default ?? schemastery
  ConfigSchema = z.object({
    hotkey: z.string().default('CommandOrControl+Shift+E').description('全局热键（Electron accelerator 语法，例如 CommandOrControl+Shift+E）'),
    screenshotMode: z.union(['region', 'full']).default('region').description('截图方式：region = 自由框选，full = 整屏'),
    inputRatio: z.number().default(20).description('输入区占分割区域的高度百分比（10–50），只影响「从没拖过分隔线」时的默认位置'),
    inputFontSize: z.number().default(13).description('输入框字号（px），11–20'),
    hideOnCapture: z.boolean().default(true).description('截图时把自己暂时隐藏，避免拍进悬浮窗'),
    includeClipboard: z.boolean().default(true).description('把剪贴板内容也作为上下文'),
    extraPrompt: z.string().default('').description('追加在系统提示之后的要求，例如「回答控制在 200 字内」'),
  })
} catch {
  ConfigSchema = undefined
}
export const Config = ConfigSchema

const TAG = '[dsh-summon]'
/** 协议行前缀，必须与助手端逐字一致。 */
const PREFIX = 'dsh-summon:'
const CONTEXT_CLIPBOARD_LIMIT = 1600
const HISTORY_MESSAGE_LIMIT = 16
const HISTORY_CHAR_BUDGET = 24000
const DELTA_FLUSH_MS = 40
const RESTART_BASE_MS = 750
const RESTART_MAX_MS = 30_000
const RESTART_MAX_FAILURES = 12
const STABLE_MS = 180_000
/** 一次提问里最多几轮「模型调用」（第一轮可以调工具，第二轮作答）。 */
const MAX_TOOL_ROUNDS = 2
/** 单次提问的总超时：超过就中止并告诉用户，不能无限转圈。 */
const REQUEST_TIMEOUT_MS = 75_000
/** 等用户点「允许」的时限。超时按拒绝处理。 */
const APPROVAL_TIMEOUT_MS = 120_000
/** 历史里最多留多少个会话。 */
const MAX_HISTORY_CONVERSATIONS = 30

const SYSTEM_PROMPT = [
  '你是「Summon」，一个随时被热键唤出的桌面 AI 助手。',
  '回答要求：',
  '- 直接给结论，第一句就是答案；必要时用短列表分点，不要长篇铺垫。',
  '- 你看到的上下文来自用户当时的屏幕：剪贴板内容（可能被关闭），可能还有截图。',
  '- 用户常常只丢来一小段文字或一张截图，通常是想「解释 / 翻译 / 改写 / 排查 / 总结」，先判断意图再动手，不要复述上下文。',
  '- 答案显示在一个小浮窗里，空间有限：不要输出大表格，代码块保持简短。',
  '- 需要实时信息（新闻、价格、版本、天气）时用 web_search；需要读网页全文时用 web_fetch；用户提到本机文件时用 read_file。不要凭记忆猜测这些信息。',
  '- 这是一个热键呼出的轻量助手：搜索**一次**就够了，最多再去读一个页面；不要连续多轮搜索，用户等的是几秒内的答案。',
  '- 不确定的事实明说不确定，不要编造。',
  '默认使用与用户提问相同的语言作答。',
].join('\n')

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} config
 */
export function apply(ctx, config = {}) {
  const home = process.env.DSH_HOME || join(process.env.HOME || '', '.dsh')
  const helperHome = process.env.DSH_SUMMON_HOME || join(home, 'summon')
  const helperDir = decodeURIComponent(new URL('../runtime/overlay/', import.meta.url).pathname)

  /** @type {Map<string, {messages: unknown[]}>} */
  const conversations = new Map()
  /** @type {Map<string, AbortController>} */
  const inflight = new Map()
  /** @type {Map<string, {answer: string, reasoning: string}>} */
  const deltaBuffers = new Map()
  /** 待用户确认的写操作：token -> resolve(allowed) */
  const pendingApprovals = new Map()
  /** 临时会话：不写历史、不出现在历史列表里。 */
  const ephemeralIds = new Set()
  /** 临时会话太多时清理，避免长期留在内存里。 */
  const MAX_EPHEMERAL = 20

  let disposed = false
  let child = null
  let childStartedAt = 0
  let consecutiveFailures = 0
  let restartTimer = null
  let flushTimer = null
  let endpoint = null // { port, token }
  /** 浏览器半边推来的主题色板，等助手就绪后下发。 */
  let themePalette = null
  let stdoutBuffer = ''

  // 宿主进程的 stdout 在桌面应用里看不到，所以自己留一份可读的日志，
  // 出问题时直接看 ~/.dsh/summon/host.log。
  const logFile = join(helperHome, 'host.log')
  const log = (level, message) => {
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${message}`
    if (level === 'error') console.error(`${TAG} ${message}`)
    else if (level === 'warn') console.warn(`${TAG} ${message}`)
    else console.log(`${TAG} ${message}`)
    try {
      mkdirSync(helperHome, { recursive: true })
      if (statSync(logFile, { throwIfNoEntry: false })?.size > 512 * 1024) writeFileSync(logFile, '')
      appendFileSync(logFile, `${line}\n`)
    } catch {
      /* 日志写不动不影响主流程 */
    }
  }

  log(
    'info',
    ConfigSchema ? '设置页 schema 已就绪' : '设置页 schema 不可用（没解析到 @deepseek-ai/schemastery）',
  )

  /* ---------------------------------------------------------------- *
   * 历史持久化
   * ---------------------------------------------------------------- */

  const historyFile = join(helperHome, 'history.json')

  const textOf = (message) =>
    (message?.content ?? [])
      .filter((block) => block?.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim()

  /** 用户消息里带着注入的上下文前缀，标题只该取用户真正问的那句。 */
  function stripContextPrefix(text) {
    return String(text ?? '')
      .replace(/^【当前上下文】[\s\S]*?\n\n/, '')
      .trim()
  }

  function titleOf(messages) {
    const first = messages.find((message) => message.role === 'user')
    const text = first ? stripContextPrefix(textOf(first)) : ''
    return (text || '新对话').replace(/\s+/g, ' ').slice(0, 48)
  }

  /** 落盘前剥掉图片块：截图附件不适合塞进历史文件。 */
  const withoutImages = (messages) =>
    messages.map((message) => ({
      ...message,
      content: (message.content ?? []).filter((block) => block?.type !== 'image'),
    }))

  function loadHistory() {
    try {
      const raw = JSON.parse(readFileSync(historyFile, 'utf8'))
      for (const item of raw?.conversations ?? []) {
        if (!item?.id || !Array.isArray(item.messages)) continue
        const stored = typeof item.title === 'string' ? item.title : ''
        conversations.set(String(item.id), {
          messages: item.messages,
          // 老版本把上下文前缀也存进标题了，载入时顺手洗干净
          title: stored && !stored.startsWith('【当前上下文】') ? stored : titleOf(item.messages),
          updatedAt: Number(item.updatedAt ?? 0),
        })
      }
      log('info', `载入历史 ${conversations.size} 段对话`)
    } catch (error) {
      if (error?.code !== 'ENOENT') log('warn', `读取历史失败：${error.message}`)
    }
  }

  function saveHistory() {
    try {
      const entries = [...conversations.entries()]
        .filter(([id]) => !ephemeralIds.has(id))
        .map(([id, conversation]) => ({
          id,
          title: conversation.title ?? titleOf(conversation.messages),
          updatedAt: conversation.updatedAt ?? Date.now(),
          messages: withoutImages(conversation.messages),
        }))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, MAX_HISTORY_CONVERSATIONS)
      mkdirSync(helperHome, { recursive: true })
      writeFileSync(historyFile, JSON.stringify({ conversations: entries }), 'utf8')
    } catch (error) {
      log('warn', `写历史失败：${error.message}`)
    }
  }

  /** 把一段对话压成「问 / 答」列表给悬浮窗展示。 */
  function turnsOf(conversation) {
    const turns = []
    for (const message of conversation.messages) {
      if (message.role === 'user') {
        const question = textOf(message)
        if (question) turns.push({ q: question.slice(0, 200), a: '' })
      } else if (message.role === 'assistant' && turns.length > 0) {
        turns[turns.length - 1].a = textOf(message).slice(0, 400)
      }
    }
    return turns
  }

  /* ---------------------------------------------------------------- *
   * 宿主 → 助手
   * ---------------------------------------------------------------- */

  function post(message) {
    if (!endpoint) return
    void fetch(`http://127.0.0.1:${endpoint.port}/host`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-summon': endpoint.token },
      body: JSON.stringify(message),
    }).catch((error) => {
      log('warn', `向助手推送失败：${error.message}`)
    })
  }

  function queueDelta(id, channel, text) {
    let buffer = deltaBuffers.get(id)
    if (!buffer) {
      buffer = { answer: '', reasoning: '' }
      deltaBuffers.set(id, buffer)
    }
    if (channel === 'reasoning') buffer.reasoning += text
    else buffer.answer += text
    if (flushTimer) return
    flushTimer = setTimeout(flushDeltas, DELTA_FLUSH_MS)
    flushTimer.unref?.()
  }

  function flushDeltas() {
    flushTimer = null
    for (const [id, buffer] of deltaBuffers) {
      if (buffer.answer) post({ t: 'delta', id, text: buffer.answer, channel: 'answer' })
      if (buffer.reasoning) post({ t: 'delta', id, text: buffer.reasoning, channel: 'reasoning' })
      buffer.answer = ''
      buffer.reasoning = ''
    }
    deltaBuffers.clear()
  }

  /** 把一次会改动机器上的工具的调用，摘要成给用户看的一句话。 */
  function describeCall(call) {
    let args = {}
    try {
      args = JSON.parse(call.arguments || '{}')
    } catch {
      /* 解析失败就只显示工具名 */
    }
    if (call.name === 'write_file') {
      const chars = String(args.content ?? '').length
      return { title: '要写入文件', detail: `${args.path ?? '(未指定路径)'}（${chars} 字符）` }
    }
    if (call.name === 'run_command') {
      return { title: '要执行命令', detail: `${args.command ?? '(空命令)'}${args.cwd ? `\n工作目录：${args.cwd}` : ''}` }
    }
    return { title: `要调用 ${toolLabel(call.name)}`, detail: call.arguments }
  }

  /**
   * 等待用户在悬浮窗里点允许。没连上助手、超时、或插件卸载都按拒绝处理——
   * 写文件和跑命令这种操作，宁可拒绝也不能默认放行。
   */
  function requestApproval(call) {
    const { title, detail } = describeCall(call)
    const token = `apr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    log('info', `等待用户确认：${title} ${detail.replace(/\n/g, ' ')}`)
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingApprovals.delete(token)
        log('warn', `确认超时，按拒绝处理：${title}`)
        resolve(false)
      }, APPROVAL_TIMEOUT_MS)
      timer.unref?.()
      pendingApprovals.set(token, (allowed) => {
        clearTimeout(timer)
        pendingApprovals.delete(token)
        log('info', `用户${allowed ? '允许' : '拒绝'}：${title}`)
        resolve(allowed)
      })
      post({ t: 'approval', token, tool: call.name, title, detail })
    })
  }

  function notifyDone(id, usage, extra = {}) {
    flushDeltas()
    post({ t: 'done', id, usage: usage ?? null, ...extra })
  }

  function notifyError(id, message) {
    flushDeltas()
    post({ t: 'error', id, message })
  }

  /* ---------------------------------------------------------------- *
   * 助手 → 宿主
   * ---------------------------------------------------------------- */

  function onHelperMessage(message) {
    switch (message.t) {
      case 'ready':
        endpoint = { port: Number(message.port), token: String(message.token) }
        if (themePalette) post({ t: 'theme', palette: themePalette })
        post({
          t: 'config',
          ...(typeof config?.hotkey === 'string' && config.hotkey.trim()
            ? { hotkey: config.hotkey.trim() }
            : {}),
          hideOnCapture: config?.hideOnCapture !== false,
          includeClipboard: config?.includeClipboard !== false,
          inputFontSize: normalizeFontSize(config?.inputFontSize),
          inputRatio: normalizeRatio(config?.inputRatio),
          screenshotMode: config?.screenshotMode === 'full' ? 'full' : 'region',
        })
        log(
          'info',
          `助手已就绪 pid=${message.pid} platform=${message.platform} hotkey=${message.hotkey} port=${message.port}`,
        )
        break
      case 'state':
        if (message.ok === false) log('warn', `热键 ${message.hotkey} 未能注册，可能被其他应用占用`)
        break
      case 'ask':
        void handleAsk(message)
        break
      case 'cancel': {
        const controller = inflight.get(message.id)
        if (controller) {
          controller.abort(new Error('cancelled by user'))
          inflight.delete(message.id)
        }
        break
      }
      case 'open-in-dsh': {
        const conv = conversations.get(String(message.conversationId ?? ''))
        if (!conv || conv.messages.length === 0) {
          post({ t: 'notice', message: '这段对话还是空的，先问一句再带过去' })
          break
        }
        log('info', `收到「带进 DSH」请求：${conv.messages.length} 条消息`)
        post({ t: 'notice', message: '正在准备新会话…' })
        void handOffToDsh(conv).catch((error) => {
          log('error', `带进 DSH 失败：${error?.message ?? error}`)
          post({ t: 'notice', message: `带进 DSH 失败：${error?.message ?? error}` })
        })
        break
      }
      case 'history-latest': {
        const latest = [...conversations.entries()]
          .filter(([convId]) => !ephemeralIds.has(convId))
          .sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0))[0]
        if (!latest) {
          post({ t: 'history-opened', conversationId: '', turns: [] })
          break
        }
        post({ t: 'history-adopt', conversationId: latest[0] })
        post({ t: 'history-opened', conversationId: latest[0], turns: turnsOf(latest[1]) })
        break
      }
      case 'history-open': {
        const convId = String(message.conversationId ?? '')
        const conversation = conversations.get(convId)
        if (!conversation) {
          post({ t: 'history-opened', conversationId: convId, turns: [], missing: true })
          break
        }
        post({ t: 'history-opened', conversationId: convId, turns: turnsOf(conversation) })
        break
      }
      case 'approval-result': {
        const resolve = pendingApprovals.get(String(message.token))
        if (resolve) resolve(Boolean(message.allowed))
        break
      }
      case 'log':
        log(message.level === 'warn' ? 'warn' : message.level === 'error' ? 'error' : 'info', `助手：${message.message}`)
        break
      case 'bye':
        log('info', '助手主动退出')
        break
      default:
        break
    }
  }

  function consumeStdout(chunk) {
    stdoutBuffer += chunk
    let index = stdoutBuffer.indexOf('\n')
    while (index >= 0) {
      const raw = stdoutBuffer.slice(0, index).trim()
      stdoutBuffer = stdoutBuffer.slice(index + 1)
      index = stdoutBuffer.indexOf('\n')
      if (!raw) continue
      if (!raw.startsWith(PREFIX)) {
        log('warn', `助手输出：${raw}`)
        continue
      }
      let message = null
      try {
        message = JSON.parse(raw.slice(PREFIX.length))
      } catch {
        continue
      }
      if (message && typeof message.t === 'string') onHelperMessage(message)
    }
    // 带截图的一次提问可能有几百 KB，别把未收完的长行当垃圾清掉
    if (stdoutBuffer.length > 16 * 1024 * 1024) stdoutBuffer = ''
  }

  /* ---------------------------------------------------------------- *
   * 模型调用
   * ---------------------------------------------------------------- */

  function resolveModel() {
    const override = config?.model
    if (override && typeof override === 'object' && override.provider && override.model) {
      return { provider: override.provider, model: override.model, reasoningEffort: override.reasoningEffort }
    }
    const defaults = ctx.get('agentDefaultModel')
    const selection = defaults?.currentSelection?.()
    if (!selection?.provider || !selection?.model) {
      throw new Error('没有可用的默认模型，请先在 DSH 设置里选择模型')
    }
    return selection
  }

  function conversationOf(conversationId) {
    let conversation = conversations.get(conversationId)
    if (!conversation) {
      conversation = { messages: [], updatedAt: Date.now() }
      conversations.set(conversationId, conversation)
    }
    conversation.updatedAt = Date.now()
    return conversation
  }

  function trimHistory(messages) {
    const recent = messages.slice(-HISTORY_MESSAGE_LIMIT)
    let total = 0
    const kept = []
    for (let index = recent.length - 1; index >= 0; index -= 1) {
      const message = recent[index]
      const size = JSON.stringify(message.content ?? '').length
      if (total + size > HISTORY_CHAR_BUDGET && kept.length > 0) break
      total += size
      kept.unshift(message)
    }
    return kept
  }

  function contextText(context) {
    if (!context) return ''
    const lines = []
    if (context.clipboard && config?.includeClipboard !== false) {
      const text = String(context.clipboard).slice(0, CONTEXT_CLIPBOARD_LIMIT)
      lines.push(`剪贴板：\n"""\n${text}\n"""`)
    }
    if (context.screenshot) lines.push('附带：当前屏幕截图')
    return lines.length > 0 ? `【当前上下文】\n${lines.join('\n')}` : ''
  }

  async function imageBlock(context, provider, model) {
    if (!context?.screenshot?.base64) return null
    try {
      const mimeType = context.screenshot.mimeType || 'image/png'
      const bytes = Math.round((context.screenshot.base64.length * 3) / 4)
      log('info', `准备截图附件 ${context.screenshot.width}x${context.screenshot.height} 约 ${Math.round(bytes / 1024)}KB`)
      const info = await ctx.llm.resolveModelInfo(provider, model)
      const supportsImage = Array.isArray(info?.inputModalities) && info.inputModalities.includes('image')
      if (!supportsImage) {
        post({ t: 'notice', level: 'warn', message: `模型 ${model} 不支持图片，本次只用文字上下文` })
        return null
      }
      const saveStarted = Date.now()
      const saved = await ctx.attachments.saveImage({
        data: Buffer.from(context.screenshot.base64, 'base64'),
        mediaType: mimeType,
        name: mimeType === 'image/jpeg' ? 'screen.jpg' : 'screen.png',
      })
      log('info', `截图已落盘 ${Date.now() - saveStarted}ms`)
      return { type: 'image', attachment: saved }
    } catch (error) {
      log('warn', `截图上传失败，本次只用文字上下文：${error.message}`)
      return null
    }
  }

  /** 跑一轮模型调用，收集完整内容块（工具调用需要原样回填给下一轮）。 */
  async function runRound({ selection, system, messages, id, controller, withTools = true }) {
    log('info', `请求模型 ${selection.provider}/${selection.model}${withTools ? '（带工具）' : ''}`)
    const blocks = []
    let answer = ''
    let finish = null
    let usage = null

    for await (const chunk of ctx.llm.stream({
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      ...(typeof config?.temperature === 'number' ? { temperature: config.temperature } : {}),
      ...(typeof config?.maxTokens === 'number' ? { maxTokens: config.maxTokens } : {}),
      ...(withTools ? { tools: TOOL_SCHEMAS } : {}),
      system,
      messages,
      signal: controller.signal,
    })) {
      if (chunk.type === 'text-delta') {
        answer += chunk.text
        queueDelta(id, 'answer', chunk.text)
      } else if (chunk.type === 'reasoning-delta') {
        queueDelta(id, 'reasoning', chunk.text)
      } else if (chunk.type === 'block-end') {
        blocks.push(chunk.block)
      } else if (chunk.type === 'usage') {
        usage = chunk.usage
      } else if (chunk.type === 'finish') {
        finish = chunk.reason
      }
    }
    return { blocks, answer, finish, usage }
  }

  async function handleAsk(message) {
    const { id, prompt } = message
    const convId = String(message.conversationId ?? 'default')
    const conversation = conversationOf(convId)
    if (!conversation.title) conversation.title = prompt.replace(/\s+/g, ' ').slice(0, 48)
    if (message.ephemeral) {
      ephemeralIds.add(convId)
      // 每次打开都是新 id，旧的不清会一直堆在内存里
      if (ephemeralIds.size > MAX_EPHEMERAL) {
        const [oldest] = ephemeralIds
        ephemeralIds.delete(oldest)
        conversations.delete(oldest)
      }
    } else {
      ephemeralIds.delete(convId)
    }

    let selection
    try {
      selection = resolveModel()
    } catch (error) {
      notifyError(id, error.message)
      return
    }

    const controller = new AbortController()
    inflight.set(id, controller)
    const startedAt = Date.now()
    let timedOut = false
    const timeoutTimer = setTimeout(() => {
      timedOut = true
      try {
        controller.abort(new Error('request timeout'))
      } catch {
        /* 忽略 */
      }
    }, REQUEST_TIMEOUT_MS)
    timeoutTimer.unref?.()
    let answer = ''
    let usage = null

    try {
      const image = await imageBlock(message.context, selection.provider, selection.model)
      const text = [contextText(message.context), prompt].filter(Boolean).join('\n\n')
      const userMessage = {
        role: 'user',
        content: image ? [{ type: 'text', text }, image] : [{ type: 'text', text }],
      }

      log(
        'info',
        `提问 ${conversation.messages.length > 0 ? '(继续)' : '(新)'} model=${selection.provider}/${selection.model}` +
          ` 字数=${prompt.length} 选区=${message.context?.selection ? '有' : '无'} 截图=${image ? '有' : '无'}`,
      )

      const system = [SYSTEM_PROMPT, typeof config?.extraPrompt === 'string' ? config.extraPrompt : '']
        .filter(Boolean)
        .join('\n\n')

      const baseMessages = [...trimHistory(conversation.messages), userMessage]
      let messages = baseMessages
      let usedTools = false
      const collected = []
      let blocks = []
      let finish = null

      // 工具轮次：模型要查东西就执行，再把结果喂回去，直到它给出最终答案
      try {
      for (let round = 1; round <= MAX_TOOL_ROUNDS; round += 1) {
        const result = await runRound({ selection, system, messages, id, controller })
        blocks = result.blocks
        answer = result.answer
        finish = result.finish
        if (result.usage) usage = result.usage

        if (finish?.kind === 'error') {
          notifyError(id, finish.failure?.message ?? '模型调用失败')
          return
        }
        if (finish?.kind === 'aborted' || controller.signal.aborted) {
          notifyError(id, timedOut ? `超时（${REQUEST_TIMEOUT_MS / 1000} 秒）已中止` : '已取消')
          return
        }

        const toolCalls = blocks.filter((block) => block.type === 'tool-call')
        if (toolCalls.length === 0) break
        if (round === MAX_TOOL_ROUNDS) {
          notifyError(id, '工具调用轮次太多，已停止')
          return
        }

        const labels = [...new Set(toolCalls.map((call) => toolLabel(call.name)))].join('、')
        post({ t: 'notice', message: `正在${labels}…` })
        log('info', `工具调用：${toolCalls.map((call) => `${call.name}(${call.arguments.slice(0, 120)})`).join(' | ')}`)

        messages = [
          ...messages,
          {
            id: `assistant-${id}-${round}`,
            role: 'assistant',
            content: blocks,
            source: { kind: 'model', provider: selection.provider, model: selection.model },
          },
        ]

        usedTools = true
        // 模型常常一次给两三个搜索：并行跑，串行会把 3 秒拖成 10 秒
        const outcomes = await Promise.all(
          toolCalls.map(async (call) => {
            if (NEEDS_APPROVAL.has(call.name)) {
              const allowed = await requestApproval(call)
              if (!allowed) return { content: '用户拒绝执行，任务未完成', isError: true }
            }
            return executeTool(ctx, call, { llmProvider: selection.provider, signal: controller.signal })
          }),
        )
        // 每个工具结果单独一条消息：role 仍是 user，但 source.kind 必须是 'tool'，
        // 否则账户侧的 Messages 序列化器会把它当成普通用户内容而拒绝 tool-result 块。
        const resultMessages = toolCalls.map((call, index) => {
          const outcome = outcomes[index]
          collected.push({ name: call.name, content: String(outcome.content) })
          log(
            outcome.isError ? 'warn' : 'info',
            `工具返回 ${call.name}：${String(outcome.content).slice(0, 160).replace(/\n/g, ' ⏎ ')}`,
          )
          // 形状对齐 createToolResultMessage：独立的 tool 角色消息，
          // content 只放文本块（不能再包一层 tool-result），并带上 toolCallId / isError。
          // 必须紧跟在带 tool-call 的 assistant 消息之后，顺序错了适配器会报 INVALID_REQUEST。
          return {
            id: `tool-${id}-${round}-${index}`,
            role: 'tool',
            toolCallId: call.id,
            isError: outcome.isError,
            content: [{ type: 'text', text: String(outcome.content) }],
            source: { kind: 'tool', callId: call.id },
          }
        })

        messages = [...messages, ...resultMessages]
      }
      } catch (error) {
        // 工具链路出错不等于没法回答。退一步：把已经拿到的工具结果写成纯文本上下文，
        // 再跑一轮「不带工具」的普通回答——不依赖任何服务端对 tool-result 消息的支持。
        if (!usedTools) throw error
        if (collected.length === 0) throw error
        log('warn', `工具消息回填失败，改用纯文本上下文重试：${error?.message ?? error}`)
        const digest = collected
          .map((item, index) => `[${index + 1}] ${item.name}
${item.content.slice(0, 4000)}`)
          .join('\n\n')
        const augmented = [
          ...trimHistory(conversation.messages),
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `${text}\n\n【工具结果】\n${digest}\n\n请只依据以上结果作答，并说明信息的时间范围。`,
              },
            ],
          },
        ]
        const fallback = await runRound({
          selection,
          system,
          messages: augmented,
          id,
          controller,
          withTools: false,
        })
        blocks = fallback.blocks
        answer = fallback.answer
        if (fallback.usage) usage = fallback.usage
        post({ t: 'notice', message: '已用文字上下文重试' })
      }

      conversation.messages = [
        ...conversation.messages,
        userMessage,
        {
          id: `final-${id}`,
          role: 'assistant',
          content: blocks,
          source: { kind: 'model', provider: selection.provider, model: selection.model },
        },
      ]

      const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
      log(
        'info',
        `完成 ${seconds}s 回答 ${answer.length} 字，token 入 ${usage?.inputTokens ?? '?'} 出 ${usage?.outputTokens ?? '?'}`,
      )
      conversation.title = conversation.title ?? titleOf(conversation.messages)
      saveHistory()
      notifyDone(id, usage)
    } catch (error) {
      // 用户主动中断：保留已经生成的部分，按「完成（已中断）」收尾，不弹错误
      if (controller.signal.aborted && !timedOut) {
        log('info', `用户中断，保留已生成的 ${answer.length} 字`)
        conversation.messages = [
          ...conversation.messages,
          userMessage,
          {
            id: `final-${id}`,
            role: 'assistant',
            content: [{ type: 'text', text: answer }],
            source: { kind: 'model', provider: selection.provider, model: selection.model },
          },
        ]
        if (answer) saveHistory()
        notifyDone(id, usage, { aborted: true })
        return
      }
      log('error', `提问失败：${error?.message ?? error}`)
      notifyError(
        id,
        timedOut ? `超时（${REQUEST_TIMEOUT_MS / 1000} 秒）已中止` : `${error?.message ?? '请求失败'}`,
      )
    } finally {
      clearTimeout(timeoutTimer)
      inflight.delete(id)
    }
  }

  /* ---------------------------------------------------------------- *
   * 带进 DSH：把当前对话变成一个真实会话
   * ---------------------------------------------------------------- */

  /** 把对话压成 markdown，供兜底路径（剪贴板/文件）使用。 */
  function conversationToMarkdown(conversation) {
    const lines = []
    for (const message of conversation.messages) {
      const text = textOf(message)
      if (!text) continue
      lines.push(message.role === 'user' ? `### 我\n\n${text}` : `### 助手\n\n${text}`)
    }
    return lines.join('\n\n')
  }

  /** 待客户端打开的新会话 id；浏览器半边轮询取走后清空。 */
  let pendingOpenSession = null
  /** 交接出去的会话要保持 agent 存活：dispose 会让它从客户端列表里消失。 */
  const handedOffSessions = new Map()

  /**
   * 把当前对话写成一个真实的 DSH 会话：
   * 用 seed 事件直接落盘（seq 必须等于数组下标、time 为非负毫秒），
   * 建完立刻 dispose——会话已在磁盘上，UI 打开时会自己 resume。
   */
  async function handOffToDsh(conversation) {
    const agents = ctx.get('agents')
    if (!agents?.create) throw new Error('当前环境不支持创建会话')

    let selection
    try {
      selection = resolveModel()
    } catch (error) {
      throw new Error(error.message)
    }

    // 会话必须挂在某个 workspace 下，GUI 才会列出它
    const registry = ctx.get('workspaceRegistry')
    const workspaces = registry?.list?.() ?? []
    const workspace = workspaces[0]
    if (!workspace?.path) throw new Error('没有可用的 workspace，先在 DSH 里建一个')
    if (typeof workspace.attachSession !== 'function') throw new Error('这个 DSH 版本不支持挂载会话')

    const sessionId = `summon-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${randomUUID().slice(0, 4)}`
    const now = Date.now()
    const seed = []
    let seq = 0

    // 关键：必须有 turn/start，否则会话投影里的 blank 永远为 true，
    // 侧栏会把它当成「空会话」——只在选中时可见，切走就消失。
    const push = (type, data, opts) => {
      seed.push({ type, seq, time: now, ...(opts ?? {}), data })
      seq += 1
    }

    const messages = []
    for (const message of conversation.messages) {
      const text = textOf(message)
      if (text) messages.push({ role: message.role, text })
    }
    // 只保留最后一段往返：turn/start 之前要有用户消息，之后跟着回答
    const cut = messages.map((m) => m.role).lastIndexOf('user')
    const tail = cut >= 0 ? messages.slice(cut) : messages

    let turnStarted = false
    for (const message of tail) {
      if (message.role === 'user') {
        push('user/message', {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: message.text }],
          source: { kind: 'user' },
        }, { surfaceOp: 'append' })
        if (!turnStarted) {
          push('turn/start', { turn: 0 })
          push('step/start', { turn: 0, step: 0 })
          turnStarted = true
        }
      } else if (message.role === 'assistant') {
        if (!turnStarted) {
          push('turn/start', { turn: 0 })
          push('step/start', { turn: 0, step: 0 })
          turnStarted = true
        }
        push('assistant/message', {
          turn: 0,
          step: 0,
          stream: [],
          message: {
            id: randomUUID(),
            role: 'assistant',
            content: [{ type: 'text', text: message.text }],
            source: { kind: 'model', provider: selection.provider, model: selection.model },
          },
        }, { surfaceOp: 'append' })
        push('step/end', { turn: 0, step: 0 })
      }
    }
    if (turnStarted) push('turn/end', { turn: 0, reason: { kind: 'completed' } })

    if (seed.length === 0) throw new Error('这段对话没有可带过去的内容')

    // 补一条标题事件，否则侧栏会显示成「新会话」
    const title = (conversation.title ?? '来自 Summon 的对话').replace(/\s+/g, ' ').slice(0, 48)
    push('session/title', { title, messageSeqs: [0], source: { kind: 'fallback' } })

    log('info', `创建会话 ${sessionId}（${seed.length} 条事件，cwd=${workspace.path}）`)
    const handle = await agents.create({
      sessionId,
      meta: { cwd: workspace.path },
      seed,
      agentOptions: { provider: selection.provider, model: selection.model },
    })

    // 千万不能立刻 dispose：那会触发 session/disposed，客户端把会话从列表里摘掉，
    // 随后 openSession 就会报 unknown session。让 agent 挂着，GUI 打开时直接复用它。
    handedOffSessions.set(sessionId, handle)

    await workspace.attachSession(sessionId)
    log('info', `会话已建好并挂进 workspace：${sessionId}`)
    pendingOpenSession = sessionId
    post({ t: 'notice', message: '已在 DSH 建好新会话，正在打开…' })
  }

  /* ---------------------------------------------------------------- *
   * 助手进程的启动与守护
   * ---------------------------------------------------------------- */

  function start() {
    if (disposed) return
    const electron = ensureElectron(home, log)
    if (!electron) {
      log('info', 'Electron 还没有就位，稍后自动重试')
      scheduleRestart(RESTART_MAX_MS)
      return
    }

    try {
      mkdirSync(home, { recursive: true })
    } catch {
      /* 目录已存在 */
    }

    const env = {
      ...process.env,
      DSH_SUMMON_HOME: helperHome,
      DSH_SUMMON_HOST_PID: String(process.pid),
      ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
    }
    // 必须 delete：置空串会让 Electron 直接 abort(134)
    delete env.ELECTRON_RUN_AS_NODE

    let spawned
    try {
      spawned = spawn(electron, [helperDir], {
        cwd: home,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      log('error', `启动助手失败：${error.message}`)
      onCrash()
      return
    }

    child = spawned
    childStartedAt = Date.now()
    endpoint = null
    stdoutBuffer = ''

    spawned.stdout.setEncoding('utf8')
    spawned.stdout.on('data', consumeStdout)
    spawned.stderr.setEncoding('utf8')
    spawned.stderr.on('data', (chunk) => {
      for (const line of String(chunk).split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        if (/DevTools|Secure coding|IMKCFRunLoop|NSApplication/.test(trimmed)) continue
        log('warn', `助手 stderr：${trimmed}`)
      }
    })

    spawned.on('error', (error) => {
      log('error', `助手进程错误：${error.message}`)
      if (child === spawned) child = null
      onCrash()
    })

    spawned.on('exit', (code, signal) => {
      log('info', `助手退出 code=${code ?? 'null'} signal=${signal ?? 'null'}`)
      if (child === spawned) child = null
      endpoint = null
      if (disposed) return
      if (Date.now() - childStartedAt >= STABLE_MS) consecutiveFailures = 0
      onCrash()
    })
  }

  function onCrash() {
    if (disposed) return
    consecutiveFailures += 1
    if (consecutiveFailures >= RESTART_MAX_FAILURES) {
      log(
        'error',
        `助手连续启动失败 ${consecutiveFailures} 次，已停止自动重启；请检查 Electron 是否可执行、端口是否被占用`,
      )
      return
    }
    const delay = Math.min(RESTART_BASE_MS * 2 ** (consecutiveFailures - 1), RESTART_MAX_MS)
    scheduleRestart(delay)
  }

  function scheduleRestart(delay) {
    if (disposed || restartTimer) return
    restartTimer = setTimeout(() => {
      restartTimer = null
      start()
    }, delay)
    restartTimer.unref?.()
  }

  function stop() {
    disposed = true
    if (restartTimer) {
      clearTimeout(restartTimer)
      restartTimer = null
    }
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    for (const controller of inflight.values()) {
      try {
        controller.abort(new Error('plugin unloaded'))
      } catch {
        /* 忽略 */
      }
    }
    inflight.clear()
    for (const resolve of pendingApprovals.values()) resolve(false)
    pendingApprovals.clear()
    endpoint = null
    if (child) {
      try {
        child.kill('SIGTERM')
      } catch {
        /* 忽略 */
      }
      const dying = child
      child = null
      // Electron 收 SIGTERM 后关窗是异步的，给它一点时间再补刀
      const timer = setTimeout(() => {
        try {
          dying.kill('SIGKILL')
        } catch {
          /* 已经退了 */
        }
      }, 3000)
      timer.unref?.()
    }
  }

  // 给浏览器半边用的配置通道：读当前取值 / 写回 DSH 插件配置。
  // 页面与宿主同源，靠连接层的 peer 鉴权；这里只做参数校验和写入。
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      const dispose = webCtx.webServer.register({
        kind: 'prefix',
        path: '/dsh-summon',
        handler: async (req, res) => {
          /**
           * 这只接受「同源」请求，也就是 DSH 自己那个页面发出来的：
           *  - 带 Origin：Host 必须与 Origin 完全一致（回环地址之间允许 localhost / 127.0.0.1 互换）；
           *  - 不带 Origin：只放行读取（GET/HEAD），写操作一律拒绝。
           * 这样浏览器里任何一个其他网页（无论是否跑在 localhost 的别的端口）都调不动这些路由。
           */
          const isLoopback = (name) =>
            name === '127.0.0.1' || name === 'localhost' || name === '::1'

          const sameOrigin = (req) => {
            const origin = req.headers.origin
            if (!origin) return req.method === 'GET' || req.method === 'HEAD'
            try {
              const from = new URL(origin)
              const self = new URL(`http://${req.headers.host ?? 'localhost'}`)
              const a = (from.hostname || '').replace(/^\[|\]$/g, '')
              const b = (self.hostname || '').replace(/^\[|\]$/g, '')
              if (from.port !== self.port) return false
              return a === b || (isLoopback(a) && isLoopback(b))
            } catch {
              return false
            }
          }

          const guard = () => {
            if (sameOrigin(req)) return true
            log(
              'warn',
              `拒绝非同源请求 ${req.method} ${req.url} origin=${req.headers.origin ?? '(none)'} host=${req.headers.host ?? '(none)'}`,
            )
            send(403, { error: 'cross-origin request refused' })
            return false
          }

          const send = (status, body) => {
            res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify(body))
          }
          try {
            const pathname = new URL(req.url ?? '/', 'http://localhost').pathname

            if (pathname.endsWith('/theme') && req.method === 'POST') {
              if (!guard()) return
              const chunks = []
              for await (const chunk of req) chunks.push(chunk)
              const palette = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
              if (palette && typeof palette === 'object') {
                log('info', `收到主题色板 mode=${palette.mode ?? '?'} bg=${palette.bg ?? '?'}`)
                themePalette = palette
                post({ t: 'theme', palette })
                send(200, { ok: true })
              } else {
                send(400, { error: 'invalid palette' })
              }
              return
            }

            if (pathname.endsWith('/client-log') && req.method === 'POST') {
              const chunks = []
              for await (const chunk of req) chunks.push(chunk)
              const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
              const text = String(payload?.message ?? '')
              log(payload?.level === 'warn' ? 'warn' : 'info', `客户端：${text}`)
              // 会话真的打开了，再让悬浮窗收起（失败时保持展开，好让用户看到报错）
              if (text.startsWith('已打开会话')) post({ t: 'jump-done' })
              send(200, { ok: true })
              return
            }

            if (pathname.endsWith('/pending-open') && req.method === 'GET') {
              const sessionId = pendingOpenSession
              pendingOpenSession = null
              send(200, { sessionId })
              return
            }

            if (pathname.endsWith('/options') && req.method === 'GET') {
              send(200, {
                hotkey: typeof config?.hotkey === 'string' ? config.hotkey : '',
                hideOnCapture: config?.hideOnCapture !== false,
                inputFontSize: normalizeFontSize(config?.inputFontSize),
                inputRatio: normalizeRatio(config?.inputRatio),
                screenshotMode: config?.screenshotMode === 'full' ? 'full' : 'region',
          screenshotMode: config?.screenshotMode === 'full' ? 'full' : 'region',
          inputRatio: normalizeRatio(config?.inputRatio),
          screenshotMode: config?.screenshotMode === 'full' ? 'full' : 'region',
                includeClipboard: config?.includeClipboard !== false,
                      extraPrompt: typeof config?.extraPrompt === 'string' ? config.extraPrompt : '',
              })
              return
            }
            if (pathname.endsWith('/options') && req.method === 'POST') {
              if (!guard()) return
              const chunks = []
              for await (const chunk of req) chunks.push(chunk)
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
              const editor = ctx.get('configEditor')
              const entry = ctx.fiber?.entry
              if (!editor || !entry) {
                send(409, { error: '这个环境不支持写配置' })
                return
              }
              await editor.edit(entry, (current) => ({
                ...current,
                ...(typeof body.hotkey === 'string' && body.hotkey.trim() ? { hotkey: body.hotkey.trim() } : {}),
                ...(typeof body.inputFontSize === 'number' ? { inputFontSize: normalizeFontSize(body.inputFontSize) } : {}),
                ...(body.screenshotMode === 'region' || body.screenshotMode === 'full' ? { screenshotMode: body.screenshotMode } : {}),
                ...(typeof body.inputRatio === 'number' ? { inputRatio: normalizeRatio(body.inputRatio) } : {}),
                ...(typeof body.hideOnCapture === 'boolean' ? { hideOnCapture: body.hideOnCapture } : {}),
                ...(typeof body.includeClipboard === 'boolean' ? { includeClipboard: body.includeClipboard } : {}),
                ...(typeof body.extraPrompt === 'string' ? { extraPrompt: body.extraPrompt } : {}),
              }))
              send(200, { ok: true })
              return
            }
            send(405, { error: 'method not allowed' })
          } catch (error) {
            log('warn', `设置通道失败：${error?.message ?? error}`)
            send(500, { error: String(error?.message ?? error) })
          }
        },
      })
      return () => dispose()
    }, 'dsh-summon.options-route')
  })

  // 诊断：交接出去的会话如果被释放，说明有人在 dispose 它
  ctx.effect(() => {
    const off = ctx.on('session/disposed', (session) => {
      if (handedOffSessions.has(session?.id)) {
        log('warn', `交接会话被释放了：${session.id}（它会在客户端列表里消失）`)
      }
    })
    return () => {
      if (typeof off === 'function') off()
    }
  }, 'dsh-summon.handoff-watch')

  ctx.effect(() => {
    loadHistory()
    start()
    return () => stop()
  }, 'dsh-summon.overlay')
}
