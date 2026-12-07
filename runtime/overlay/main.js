'use strict'

/**
 * dsh-summon 悬浮助手（Electron 主进程）
 *
 * 职责：
 *  - 注册全局热键，按下即在光标所在屏幕的上方弹出悬浮输入窗
 *  - 弹出前采集上下文：前台应用、窗口标题、选中文本、剪贴板（可选截图）
 *  - 与 DSH 宿主插件双向通信，拿到流式 token
 *  - 托盘常驻、失焦隐藏、Esc 关闭
 *
 * 传输（两个方向不对称，这是刻意的）：
 *   助手 → 宿主：stdout 按行 JSON，行首带 `dsh-summon:` 前缀
 *   宿主 → 助手：助手自己起的 127.0.0.1 随机端口 HTTP 服务（POST /host，带一次性 token）
 *
 * 为什么不都用 stdin：Electron 主进程在 Windows 上收不到 piped stdin（electron#4218），
 * 所以反方向不能依赖 stdin；宿主进程活着与否由「宿主 pid 轮询 + stdout EPIPE」两项守卫。
 */

const http = require('node:http')
const path = require('node:path')
const crypto = require('node:crypto')

const electron = require('electron')
const {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  clipboard,
  screen,
  nativeImage,
  shell,
  systemPreferences,
} = electron

const fs = require('node:fs')

const { loadConfig, ensureConfigFile } = require('./config')
const { captureRegionInteractive, captureScreen, permissionState } = require('./context')

// Chromium 的 userData 必须落在我们自己的目录里：默认会写 ~/Library/Application Support/<app>，
// 既污染用户目录，也会和别的 Electron 应用抢 singleton lock。
const USER_DATA_DIR =
  process.env.DSH_SUMMON_HOME ||
  path.join(app.getPath('home'), '.dsh', 'summon')
try {
  fs.mkdirSync(path.join(USER_DATA_DIR, 'chromium'), { recursive: true })
  app.setPath('userData', path.join(USER_DATA_DIR, 'chromium'))
} catch (error) {
  // 设不进去就让 Electron 用默认目录，不因此起不来
  console.warn(`[dsh-summon] 设置 userData 目录失败：${error.message}`)
}

/** 协议行前缀：两端必须逐字一致。 */
const PREFIX = 'dsh-summon:'
/** 宿主 pid 的轮询间隔（毫秒）。 */
const HOST_POLL_MS = 2000

/** @type {BrowserWindow | null} */
let win = null
/** @type {http.Server | null} */
let server = null
let callbackPort = 0
let callbackToken = ''
let config = null
let configFilePath = ''
let conversationId = crypto.randomUUID()
let lastContext = null
let lastModel = null
let pendingRequestId = null
let quitting = false
let hostPid = Number(process.env.DSH_SUMMON_HOST_PID || 0)
/** 临时会话：默认开。开了就不留上下文、不写历史。 */
let ephemeral = true
/** 钉住：窗口失焦也不收起。 */
let pinned = false
/** 当前进程里是否已经有过对话（用来判断要不要去捞历史） */
let hasConversation = false
/** 记忆模式专用的会话 id：切到临时的时候要把它存下来，切回来复原。 */
let memoryConversationId = conversationId
/** 记忆会话里是否真的有过内容 */
let memoryHasConversation = false
/** 这次窗口打开时处于哪种模式 */
let openedAsEphemeral = true
/** 正在截屏：窗口会短暂透明，这期间不能被「失焦就收起」的逻辑打断 */
let capturing = false
/** 正在淡出收起 */
let fadingOut = null
/** 正在处理一次热键（采集上下文期间） */
let hotkeyBusy = false
/** 截图时是否把自己藏起来（透明）。关掉的话截图里会连悬浮窗一起拍进去。 */
let hideOnCapture = true
/** 是否把剪贴板作为上下文。关掉时连读都不读，界面上也不会出现剪贴板徽章。 */
let includeClipboard = true
/** 输入框字号（px）。 */
let inputFontSize = 13
/** 输入区默认占比（百分比）。 */
let inputRatio = 20
/** 截图方式：region = 自由框选，full = 整屏。 */
let screenshotMode = 'region'

/* ------------------------------------------------------------------ *
 * 助手 → 宿主（stdout）
 * ------------------------------------------------------------------ */

function emit(message) {
  try {
    process.stdout.write(`${PREFIX}${JSON.stringify(message)}\n`)
  } catch {
    // 管道断了说明宿主没了，交给管道守卫处理
  }
}

function log(level, message) {
  emit({ t: 'log', level, message })
}

/* ------------------------------------------------------------------ *
 * 宿主 → 助手（本地 HTTP 回调）
 * ------------------------------------------------------------------ */

function startCallbackServer() {
  callbackToken = crypto.randomBytes(16).toString('hex')
  server = http.createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/host') {
      response.writeHead(404).end()
      return
    }
    if (request.headers['x-dsh-summon'] !== callbackToken) {
      response.writeHead(403).end()
      return
    }
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk) => {
      body += chunk
      if (body.length > 4 * 1024 * 1024) request.destroy()
    })
    request.on('end', () => {
      let message = null
      try {
        message = JSON.parse(body)
      } catch {
        response.writeHead(400).end()
        return
      }
      try {
        onHostMessage(message)
      } catch (error) {
        log('warn', `处理宿主消息失败：${error.message}`)
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      callbackPort = server.address().port
      resolve()
    })
  })
}

function onHostMessage(message) {
  switch (message.t) {
    case 'config':
      if (message.model) lastModel = message.model
      if (typeof message.hideOnCapture === 'boolean') hideOnCapture = message.hideOnCapture
      if (typeof message.includeClipboard === 'boolean') includeClipboard = message.includeClipboard
      if (typeof message.inputFontSize === 'number') inputFontSize = message.inputFontSize
      if (typeof message.inputRatio === 'number') inputRatio = message.inputRatio
      if (message.screenshotMode === 'region' || message.screenshotMode === 'full') {
        screenshotMode = message.screenshotMode
      }
      if (typeof message.hotkey === 'string' && message.hotkey.trim() && message.hotkey !== config.hotkey) {
        config.hotkey = message.hotkey.trim()
        registerHotkey()
        log('info', `热键已更新为 ${config.hotkey}`)
      }
      break
    case 'delta':
      forwardToRenderer('stream:delta', {
        id: message.id,
        text: message.text,
        channel: message.channel === 'reasoning' ? 'reasoning' : 'answer',
      })
      break
    case 'done':
      if (message.id === pendingRequestId) pendingRequestId = null
      forwardToRenderer('stream:done', { id: message.id, usage: message.usage ?? null })
      break
    case 'error':
      if (message.id === pendingRequestId) pendingRequestId = null
      forwardToRenderer('stream:error', { id: message.id, message: message.message || '请求失败' })
      break
    case 'history-adopt':
      if (message.conversationId) {
        conversationId = message.conversationId
        memoryConversationId = message.conversationId
        hasConversation = true
        memoryHasConversation = true
      }
      break
    case 'history-opened':
      forwardToRenderer('history:opened', {
        conversationId: message.conversationId,
        turns: message.turns ?? [],
        missing: Boolean(message.missing),
      })
      break
    case 'theme':
      forwardToRenderer('theme:apply', { palette: message.palette })
      break
    case 'jump-done':
      log('info', '会话已打开，收起悬浮窗')
      hideOverlay()
      break
    case 'approval':
      // 用户可能已经把窗口藏起来了，写文件/跑命令这种请求要把它重新拉出来
      if (win && !win.isDestroyed() && !win.isVisible()) {
        win.show()
        win.focus()
        win.webContents.focus()
      }
      forwardToRenderer('approval:request', {
        token: message.token,
        tool: message.tool,
        title: message.title,
        detail: message.detail,
      })
      break
    case 'notice':
      forwardToRenderer('stream:notice', { level: message.level || 'info', message: message.message })
      break
    default:
      log('warn', `收到未知消息类型：${String(message.t)}`)
      break
  }
}

function forwardToRenderer(channel, payload) {
  if (!win || win.isDestroyed()) return
  win.webContents.send(channel, payload)
}

/* ------------------------------------------------------------------ *
 * 窗口
 * ------------------------------------------------------------------ */

const MIN_WIDTH = 460
const MIN_HEIGHT = 360

function createWindow() {
  win = new BrowserWindow({
    width: config.width,
    height: config.height,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    useContentSize: true,
    frame: false,
    transparent: true,
    resizable: true,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    // 透明窗自带阴影会在圆角外露出一圈灰边；阴影交给页面里的 CSS 画
    hasShadow: false,
    enableLargerThanScreen: true,
    focusable: true,
    backgroundColor: '#00000000',
    title: 'Summon',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: false,
    },
  })

  win.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'screen-saver')
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  win.webContents.setBackgroundThrottling(false)
  win.loadFile(path.join(__dirname, 'index.html'))

  win.webContents.on('did-fail-load', (_event, code, description) => {
    log('error', `悬浮窗加载失败 ${code} ${description}`)
  })
  win.webContents.on('render-process-gone', (_event, details) => {
    log('error', `悬浮窗渲染进程退出：${details.reason}`)
  })

  win.on('blur', () => {
    if (quitting || capturing) return
    // 钉住时不因为焦点跑掉就收起
    if (pinned) return
    hideOverlay()
  })
  // 手动拖动大小后记住，下次呼出还是这个尺寸
  let sizeTimer = null
  win.on('resize', () => {
    if (quitting) return
    if (sizeTimer) clearTimeout(sizeTimer)
    sizeTimer = setTimeout(() => {
      sizeTimer = null
      if (!win || win.isDestroyed() || win.isMinimized() || win.isMaximized()) return
      const bounds = win.getBounds()
      persistConfig({ width: bounds.width, height: bounds.height })
    }, 400)
    sizeTimer.unref?.()
  })

  // ⌘W、窗口关闭按钮都会走 close；直接销毁会让热键失效，这里改成隐藏
  win.on('close', (event) => {
    if (quitting) return
    event.preventDefault()
    hideOverlay()
  })

  win.on('closed', () => {
    win = null
  })
}

/** 窗口若真的被销毁（崩溃等），重建并等它加载完。 */
function ensureWindow() {
  if (win && !win.isDestroyed()) return Promise.resolve()
  log('warn', '悬浮窗已不存在，重建')
  createWindow()
  return new Promise((resolve) => {
    const finish = () => resolve()
    if (win.webContents.isLoading()) win.webContents.once('did-finish-load', finish)
    else finish()
  })
}

function positionOverlay() {
  if (!win || win.isDestroyed()) return
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  const bounds = win.getBounds()
  const x = Math.round(display.workArea.x + (display.workArea.width - bounds.width) / 2)
  const y = Math.round(display.workArea.y + display.workArea.height * 0.15)
  win.setPosition(x, y, false)
}

function showOverlay() {
  if (!win || win.isDestroyed()) return
  if (fadingOut) {
    clearInterval(fadingOut)
    fadingOut = null
  }
  win.setOpacity(1)
  openedAsEphemeral = ephemeral
  if (ephemeral) {
    // 临时会话：每次打开都是一张白纸
    conversationId = crypto.randomUUID()
  }
  positionOverlay()
  win.show()
  // show() 之后的真焦点在 X11 上不会自动到位
  win.focus()
  win.webContents.focus()
  win.webContents.send('overlay:open', {
    context: lastContext
      ? {
          selection: lastContext.selection,
          clipboard: lastContext.clipboard,
          screenshot: Boolean(lastContext.screenshot),
        }
      : null,
    config: {
      hotkey: config.hotkey,
      attachScreenshot: config.attachScreenshot,
      inputFontSize,
      inputRatio,
      inputHeight: Number(config.inputHeight) || 0,
    },
    permissions: permissionState(electron),
    conversationId,
    ephemeral,
    pinned,
  })

  // 记忆会话：把上次聊到哪儿捞回来；进程刚起来时先问宿主最近一段
  if (!ephemeral) {
    if (hasConversation) emit({ t: 'history-open', conversationId })
    else emit({ t: 'history-latest' })
  }
}

const FADE_OUT_MS = 130

/** 淡出再隐藏：直接 hide() 会「啪」一下消失，太硬。 */
function hideOverlay() {
  if (!win || win.isDestroyed() || !win.isVisible()) return
  if (pendingRequestId) {
    emit({ t: 'cancel', id: pendingRequestId })
    pendingRequestId = null
  }
  if (fadingOut) return
  const startedAt = Date.now()
  fadingOut = setInterval(() => {
    if (!win || win.isDestroyed()) {
      clearInterval(fadingOut)
      fadingOut = null
      return
    }
    const progress = Math.min(1, (Date.now() - startedAt) / FADE_OUT_MS)
    win.setOpacity(1 - progress)
    if (progress >= 1) {
      clearInterval(fadingOut)
      fadingOut = null
      // 必须先隐藏再复位不透明度：反过来的话窗口会在全透明后闪一帧不透明
      win.hide()
      win.setOpacity(1)
      win.webContents.send('overlay:reset')
    }
  }, 16)
}

/* ------------------------------------------------------------------ *
 * 上下文采集
 * ------------------------------------------------------------------ */

async function captureContext(options = {}) {
  const withScreenshot = options.withScreenshot ?? config.attachScreenshot
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())

  let screenshot = null
  if (withScreenshot) {
    try {
      const shot = await captureScreen(electron, display)
      screenshot = shot.image
      if (!shot.image) log('warn', `拿不到截图（${shot.reason}）`)
    } catch (error) {
      log('warn', `截图失败：${error.message}`)
    }
  }

  return {
    clipboard: includeClipboard ? clipboard.readText() || null : null,
    screenshot,
    platform: process.platform,
    capturedAt: new Date().toISOString(),
  }
}

/* ------------------------------------------------------------------ *
 * 热键
 * ------------------------------------------------------------------ */

/**
 * 截图时不要把自己拍进去，又不能让窗口「闪」：
 * 用 setOpacity(0) 把窗口变全透明（不改变层级、不丢焦点），截完立刻恢复。
 * 用 hide()/show() 会让窗口消失再出现、焦点来回跳，看起来就是闪一下。
 */
async function captureWithoutSelf(display) {
  if (!win || win.isDestroyed()) return captureScreen(electron, display)
  if (fadingOut) {
    clearInterval(fadingOut)
    fadingOut = null
  }
  if (!hideOnCapture) return captureScreen(electron, display)
  capturing = true
  win.setOpacity(0)
  try {
    await new Promise((resolve) => setTimeout(resolve, 90))
    return await captureScreen(electron, display)
  } finally {
    win.setOpacity(1)
    capturing = false
  }
}

/**
 * 弹窗已经打开时再按热键：截一张当前屏幕，挂到这次提问上。
 */
async function attachRegion() {
  if (!win || win.isDestroyed()) return
  if (fadingOut) {
    clearInterval(fadingOut)
    fadingOut = null
  }
  capturing = true
  win.setOpacity(0)
  try {
    const shot = await captureRegionInteractive(electron)
    if (!shot.image) {
      const reason = shot.reason
      forwardToRenderer('overlay:notice', {
        message:
          reason === 'denied'
            ? '需要屏幕录制权限才能截图'
            : reason === 'unsupported-platform'
              ? '框选截图目前只支持 macOS'
              : '已取消截图',
      })
      return
    }
    lastContext = { ...(lastContext ?? {}), screenshot: shot.image }
    forwardToRenderer('overlay:screenshot', { region: true })
  } catch (error) {
    log('warn', `框选截图失败：${error.message}`)
  } finally {
    capturing = false
    if (win && !win.isDestroyed()) win.setOpacity(1)
  }
}

/** 按配置选择整屏或框选，供热键与按钮共用。 */
async function captureForContext() {
  if (screenshotMode === 'full') return attachScreenshot()
  return attachRegion()
}

async function attachScreenshot() {
  if (!win || win.isDestroyed()) return
  try {
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    const shot = await captureWithoutSelf(display)
    if (!shot.image) {
      log('warn', `热键截屏失败（${shot.reason}）`)
      forwardToRenderer('overlay:notice', {
        message: shot.reason === 'denied' ? '需要屏幕录制权限才能截屏' : '这次没截到屏',
      })
      return
    }
    lastContext = { ...(lastContext ?? {}), screenshot: shot.image }
    forwardToRenderer('overlay:screenshot', { ok: true })
  } catch (error) {
    log('warn', `热键截屏异常：${error.message}`)
  }
}

async function onHotkey() {
  if (!win || win.isDestroyed()) {
    await ensureWindow()
    if (!win || win.isDestroyed()) {
      log('error', '窗口重建失败，热键无法响应')
      return
    }
  }
  if (fadingOut) {
    // 正在淡出：视作「再打开」，取消淡出即可
    clearInterval(fadingOut)
    fadingOut = null
    win.setOpacity(1)
    return
  }
  if (capturing) {
    log('info', '正在截屏，忽略这次热键')
    return
  }
  if (win.isVisible()) {
    await captureForContext()
    return
  }
  if (hotkeyBusy) {
    log('warn', '上一次呼出还在采集上下文，忽略重复热键')
    return
  }

  hotkeyBusy = true
  const startedAt = Date.now()
  try {
    // 先采集再显示：显示会抢走焦点，之后就选不中原应用的选区了。
    // 但采集不能无限等（权限弹窗、慢脚本），超过 700ms 就先开窗。
    const captured = await Promise.race([
      captureContext(),
      new Promise((resolve) => setTimeout(() => resolve(null), 700)),
    ])
    if (captured === null) log('warn', '上下文采集超时，先打开窗口')
    lastContext = captured ?? { selection: null, clipboard: null, screenshot: null }
    showOverlay()
    log('info', `热键呼出，采集耗时 ${Date.now() - startedAt}ms`)
  } catch (error) {
    log('error', `热键处理失败：${error?.message ?? error}`)
    // 采集炸了也要把窗口打开，不能什么都不发生
    showOverlay()
  } finally {
    hotkeyBusy = false
  }
}

function registerHotkey() {
  globalShortcut.unregisterAll()
  let ok = false
  try {
    ok = globalShortcut.register(config.hotkey, () => {
      void onHotkey()
    })
  } catch (error) {
    log('error', `热键注册异常：${error.message}`)
  }
  emit({ t: 'state', hotkey: config.hotkey, ok })
  if (!ok) log('warn', `热键 ${config.hotkey} 注册失败，可能被其他应用占用（可在设置页改）`)
}

/* ------------------------------------------------------------------ *
 * 配置
 * ------------------------------------------------------------------ */

function resetConversation() {
  conversationId = crypto.randomUUID()
  if (pendingRequestId) {
    emit({ t: 'cancel', id: pendingRequestId })
    pendingRequestId = null
  }
  forwardToRenderer('overlay:new-conversation', { conversationId })
}

/* ------------------------------------------------------------------ *
 * IPC
 * ------------------------------------------------------------------ */

function registerIpc() {
  ipcMain.handle('overlay:ask', async (_event, request) => {
    const prompt = String(request?.prompt ?? '').trim()
    if (!prompt) return { ok: false, reason: 'empty' }

    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    let context = lastContext
    if (request.withScreenshot) {
      // 同上：透明一下再截，不闪
      const displayForShot = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
      const shot = await captureWithoutSelf(displayForShot)
      if (shot.image) {
        context = { ...(lastContext ?? {}), screenshot: shot.image }
      } else {
        log('warn', `截图不可用（${shot.reason}）`)
        context = lastContext
      }
      lastContext = context
    }

    hasConversation = true
    if (!ephemeral) memoryHasConversation = true
    const id = crypto.randomUUID()
    pendingRequestId = id
    emit({
      t: 'ask',
      id,
      conversationId,
      ephemeral,
      prompt,
      display: { width: display.size.width, height: display.size.height },
      context,
    })
    // 截图只服务这一次提问
    if (lastContext?.screenshot) {
      lastContext = { ...lastContext, screenshot: null }
      forwardToRenderer('overlay:screenshot-cleared', {})
    }
    return { ok: true, id }
  })

  ipcMain.handle('overlay:hide', () => {
    hideOverlay()
    return true
  })

  ipcMain.handle('overlay:cancel', () => {
    if (pendingRequestId) {
      emit({ t: 'cancel', id: pendingRequestId })
      pendingRequestId = null
    }
    return true
  })

  ipcMain.handle('overlay:open-in-dsh', async () => {
    emit({ t: 'open-in-dsh', conversationId })
    return true
  })

  ipcMain.handle('overlay:capture-region', async () => {
    await captureForContext()
    return true
  })

  ipcMain.handle('overlay:capture-screenshot', async () => {
    await captureForContext()
    return true
  })

  ipcMain.handle('overlay:set-input-height', (_event, px) => {
    const height = Math.round(Number(px))
    if (!Number.isFinite(height)) return { inputHeight: Number(config.inputHeight) || 0 }
    persistConfig({ inputHeight: Math.min(600, Math.max(36, height)) })
    return { inputHeight: config.inputHeight }
  })

  ipcMain.handle('overlay:set-ephemeral', (_event, value) => {
    const next = Boolean(value)
    if (next !== ephemeral) {
      if (next) {
        // 切到临时：先把记忆会话的 id 存住，再开新的临时对话
        memoryConversationId = conversationId
        ephemeral = true
        resetConversation()
      } else {
        ephemeral = false
        if (openedAsEphemeral) {
          // 这次打开本身就是临时会话：切到记忆时从零开始，不加载上一次的记忆会话
          conversationId = crypto.randomUUID()
          memoryConversationId = conversationId
          memoryHasConversation = false
          hasConversation = false
          openedAsEphemeral = false
          forwardToRenderer('overlay:new-conversation', { conversationId })
        } else {
          // 本来就是记忆会话（中途切去过临时）：接回那段
          conversationId = memoryConversationId
          hasConversation = true
          if (memoryHasConversation) emit({ t: 'history-open', conversationId })
          else emit({ t: 'history-latest' })
        }
      }
      persistConfig({ ephemeral })
    }
    // 无论有没有变化都把真实状态回给界面，避免前端以为「点了没反应」
    emit({ t: 'state', ephemeral, pinned })
    forwardToRenderer('overlay:state', { ephemeral, pinned })
    return { ephemeral, pinned }
  })

  ipcMain.handle('overlay:set-pin', (_event, value) => {
    pinned = Boolean(value)
    if (win && !win.isDestroyed()) {
      win.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'screen-saver')
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
      if (pinned) {
        win.show()
        win.focus()
      }
    }
    emit({ t: 'state', ephemeral, pinned })
    forwardToRenderer('overlay:state', { ephemeral, pinned })
    return { ephemeral, pinned }
  })

  ipcMain.handle('overlay:approve', (_event, payload) => {
    const token = String(payload?.token ?? '')
    if (!token) return false
    emit({ t: 'approval-result', token, allowed: Boolean(payload?.allowed) })
    return true
  })

  ipcMain.handle('overlay:copy', (_event, text) => {
    clipboard.writeText(String(text ?? ''))
    return true
  })

  ipcMain.handle('overlay:new-conversation', () => {
    resetConversation()
    return { conversationId }
  })

  ipcMain.handle('overlay:permissions', () => permissionState(electron))

  ipcMain.handle('overlay:request-permission', async (_event, kind) => {
    if (process.platform !== 'darwin') return { ok: false, reason: 'unsupported-platform' }
    if (kind === 'accessibility') {
      systemPreferences.isTrustedAccessibilityClient(true)
      return { ok: true, prompted: true }
    }
    if (kind === 'screen') {
      await shell.openExternal(
        'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
      )
      return { ok: true, prompted: false }
    }
    return { ok: false, reason: 'unknown-permission' }
  })

  ipcMain.handle('overlay:model', () => lastModel)
}

/* ------------------------------------------------------------------ *
 * 宿主存活守卫
 * ------------------------------------------------------------------ */

function hostAlive() {
  if (!hostPid) return true
  try {
    process.kill(hostPid, 0)
    return true
  } catch (error) {
    // 只有 ESRCH（进程不存在）算死；EPERM 说明进程在、只是没权限，按存活处理
    return error.code !== 'ESRCH'
  }
}

function exitForDeadHost() {
  if (quitting) return
  quitting = true
  try {
    globalShortcut.unregisterAll()
  } catch {
    /* 忽略 */
  }
  app.quit()
}

function watchHost() {
  if (!hostPid) {
    log('warn', '未收到宿主 pid，跳过宿主存活探测')
    return
  }
  setInterval(() => {
    if (!hostAlive()) exitForDeadHost()
  }, HOST_POLL_MS).unref?.()
}

/* ------------------------------------------------------------------ *
 * 生命周期
 * ------------------------------------------------------------------ */

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) showOverlay()
  })

  // 宿主消失后 stdout 下一次写会 EPIPE；不挂监听会变成未捕获异常
  process.stdout.on('error', (error) => {
    if (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED') exitForDeadHost()
  })

  app.whenReady().then(async () => {
    app.setAppUserModelId('com.dsh.summon')
    // macOS 上不占 Dock；不写 LSUIElement，运行时隐藏即可
    if (process.platform === 'darwin' && app.dock) app.dock.hide()

    const loaded = loadConfig(app.getPath('home'))
    config = loaded.config
    configFilePath = loaded.file
    ephemeral = config.ephemeral !== false
    ensureConfigFile(app.getPath('home'))

    createWindow()
    registerHotkey()
    registerIpc()
    watchHost()

    try {
      await startCallbackServer()
    } catch (error) {
      log('error', `本地回调端口监听失败：${error.message}`)
      app.quit()
      return
    }

    emit({
      t: 'ready',
      pid: process.pid,
      platform: process.platform,
      hotkey: config.hotkey,
      port: callbackPort,
      token: callbackToken,
      version: app.getVersion(),
    })
  })

  // 热键偶尔会失效（系统全屏、别的应用抢占），定期自检并重注册
  setInterval(() => {
    if (quitting) return
    if (globalShortcut.isRegistered(config.hotkey)) return
    log('warn', `检测到热键 ${config.hotkey} 失效，尝试重新注册`)
    registerHotkey()
  }, 30_000).unref?.()

  app.on('will-quit', () => {
    globalShortcut.unregisterAll()
    server?.close()
  })

  app.on('window-all-closed', () => {
    // 常驻助手：窗口「关掉」只是隐藏，进程不退出
  })
}
