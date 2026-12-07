'use strict'

/**
 * 上下文采集：前端应用、窗口标题、选中文本、剪贴板、屏幕截图。
 *
 * 设计原则：
 * 1. 每次采集都有硬超时——热键必须「按下去就出现」，不能等系统权限对话框或
 *    某个脚本卡住。任何一项超时都退化成 null，悬浮窗照常显示。
 * 2. 只读、不污染：读选中文本会临时借剪贴板，读到后由调用方恢复原内容。
 * 3. 平台差异集中在本文件：darwin 已实现，win32/linux 留同样签名的实现位置。
 */

const { execFile } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

/** 带超时的 execFile，失败/超时一律 resolve(null)。 */
function run(command, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) resolve(null)
      else resolve(stdout)
    })
  })
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/* ------------------------------------------------------------------ *
 * macOS
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 * 截图
 * ------------------------------------------------------------------ */

/**
 * 抓当前屏幕。返回 { pngBase64, width, height }。
 * 没有屏幕录制权限时 desktopCapturer 会给全黑/空图，所以先查权限状态。
 */
async function captureScreen(electron, display, maxWidth = 1024) {
  const { desktopCapturer, systemPreferences } = electron
  if (process.platform === 'darwin') {
    const status = systemPreferences.getMediaAccessStatus('screen')
    if (status !== 'granted') return { image: null, reason: status }
  }
  const width = Math.min(maxWidth, Math.round(display.size.width * display.scaleFactor))
  const height = Math.round((width * display.size.height) / display.size.width)
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width, height },
    fetchWindowIcons: false,
  })
  const source = sources.find((item) => String(item.display_id) === String(display.id)) || sources[0]
  if (!source || source.thumbnail.isEmpty()) return { image: null, reason: 'empty' }
  const size = source.thumbnail.getSize()
  // 用 JPEG 而不是 PNG：屏幕截图 PNG 动辄 1-2MB，JPEG 通常 150-300KB，
  // 上传和视觉 token 都省得多。
  return {
    image: {
      base64: source.thumbnail.toJPEG(78).toString('base64'),
      mimeType: 'image/jpeg',
      width: size.width,
      height: size.height,
    },
    reason: null,
  }
}

/* ------------------------------------------------------------------ *
 * 框选截图（macOS 系统交互：拖拽选区域，Esc 取消）
 * ------------------------------------------------------------------ */

/**
 * 用系统 screencapture 让用户自己框选区域。
 * 用户取消时不产生文件，这里返回 cancelled，交给上层提示。
 */
async function captureRegionInteractive(electron, { maxWidth = 1280, timeoutMs = 120_000 } = {}) {
  if (process.platform !== 'darwin') return { image: null, reason: 'unsupported-platform' }
  const { systemPreferences, nativeImage } = electron
  if (systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
    return { image: null, reason: 'denied' }
  }
  const tool = fs.existsSync('/usr/sbin/screencapture') ? '/usr/sbin/screencapture' : 'screencapture'
  const temp = path.join(os.tmpdir(), `dsh-summon-shot-${Date.now()}.png`)
  // -i 交互框选，-x 不播放快门音，-t png 输出格式
  const out = await run(tool, ['-i', '-x', '-t', 'png', temp], timeoutMs)
  if (out === null) {
    fs.rmSync(temp, { force: true })
    return { image: null, reason: 'cancelled' }
  }
  try {
    if (!fs.existsSync(temp)) return { image: null, reason: 'cancelled' }
    const image = nativeImage.createFromPath(temp)
    if (image.isEmpty()) return { image: null, reason: 'cancelled' }
    const size = image.getSize()
    let result = image
    if (size.width > maxWidth) {
      result = image.resize({ width: maxWidth, quality: 'good' })
    }
    const resized = result.getSize()
    return {
      image: {
        base64: result.toJPEG(78).toString('base64'),
        mimeType: 'image/jpeg',
        width: resized.width,
        height: resized.height,
        region: true,
      },
      reason: null,
    }
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

/* ------------------------------------------------------------------ *
 * 权限状态
 * ------------------------------------------------------------------ */

function permissionState(electron) {
  const { systemPreferences } = electron
  if (process.platform !== 'darwin') return { accessibility: null, screen: 'unknown' }
  let accessibility = false
  try {
    accessibility = systemPreferences.isTrustedAccessibilityClient(false)
  } catch {
    accessibility = false
  }
  return { accessibility, screen: systemPreferences.getMediaAccessStatus('screen') }
}

module.exports = {
  captureRegionInteractive,
  captureScreen,
  permissionState,
  run,
  delay,
}
