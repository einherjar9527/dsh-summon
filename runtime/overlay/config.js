'use strict'

/**
 * 悬浮助手的本地配置：热键、是否默认带截图、是否读选区等。
 * 配置放在 ~/.dsh/summon/config.json，由助手自己读写（不依赖宿主插件配置树），
 * 这样改热键不需要重装插件，也不受 DSH 配置 schema 版本影响。
 */

const fs = require('node:fs')
const path = require('node:path')

const DEFAULTS = Object.freeze({
  /** Electron accelerator，macOS 用 CommandOrControl+Shift+E */
  hotkey: 'CommandOrControl+Shift+E',
  /** 临时会话：不记上下文、不进历史；关掉之后重开还能接着上次的对话 */
  ephemeral: true,
  /** 呼出时是否默认附带屏幕截图（需要屏幕录制权限） */
  attachScreenshot: false,
  /** 悬浮窗宽度 */
  width: 760,
  /** 悬浮窗高度（手动拖过之后会记住） */
  height: 560,
  /** 输入框高度（拖过分隔线就记住；0 表示按黄金分割自动算） */
  inputHeight: 0,
  /** 一个额外的前置提示，追加在系统提示之后 */
  extraPrompt: '',
})

function configPath(home) {
  const base = process.env.DSH_SUMMON_HOME || path.join(home, '.dsh', 'summon')
  return path.join(base, 'config.json')
}

function loadConfig(home) {
  const file = configPath(home)
  let stored = {}
  try {
    stored = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') {
      process.stderr.write(`[dsh-summon] 读取配置失败，改用默认值：${error.message}\n`)
    }
  }
  const config = { ...DEFAULTS }
  for (const key of Object.keys(DEFAULTS)) {
    const value = stored[key]
    if (value === undefined || value === null) continue
    if (typeof value !== typeof DEFAULTS[key]) continue
    config[key] = value
  }
  if (typeof config.width !== 'number' || !Number.isFinite(config.width)) config.width = DEFAULTS.width
  if (typeof config.height !== 'number' || !Number.isFinite(config.height)) config.height = DEFAULTS.height
  config.width = Math.min(1400, Math.max(460, Math.round(config.width)))
  config.height = Math.min(1000, Math.max(360, Math.round(config.height)))
  if (typeof config.inputHeight !== 'number' || !Number.isFinite(config.inputHeight)) config.inputHeight = 0
  config.inputHeight = config.inputHeight > 0 ? Math.min(600, Math.max(36, Math.round(config.inputHeight))) : 0
  return { config, file }
}

function ensureConfigFile(home) {
  const file = configPath(home)
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${JSON.stringify(DEFAULTS, null, 2)}\n`, 'utf8')
  }
  return file
}

module.exports = { DEFAULTS, configPath, loadConfig, ensureConfigFile }
