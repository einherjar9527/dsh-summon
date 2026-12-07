/**
 * Electron 可执行文件的定位与按需下载。
 *
 * 复用已有的 `$DSH_HOME/electron`（DSH 桌宠类插件下载的那份），没有就自己下一份放同一目录，
 * 保证一个 DSH 跑多个桌面助手时不会重复下载 100MB。
 */

import { createWriteStream, existsSync, mkdirSync, promises as fs, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFile } from 'node:child_process'

const VERSION = process.env.DSH_SUMMON_ELECTRON_VERSION || '43.3.0'
const MIRRORS = [
  'https://npmmirror.com/mirrors/electron/',
  'https://github.com/electron/electron/releases/download/',
]

const RELATIVE = {
  darwin: join('Electron.app', 'Contents', 'MacOS', 'Electron'),
  win32: 'electron.exe',
  linux: 'electron',
}

let downloading = null

/** 当前平台对应的可执行文件相对路径。 */
function relativeExecutable() {
  return RELATIVE[process.platform] ?? 'electron'
}

/** 目标目录。 */
function targetDir(home) {
  return process.env.DSH_SUMMON_ELECTRON_DIR || join(home, 'electron')
}

/** 在候选位置里找一份可用的 Electron。 */
function locate(home) {
  const override = process.env.DSH_SUMMON_ELECTRON
  if (override && existsSync(override)) return override
  const candidate = join(targetDir(home), relativeExecutable())
  return existsSync(candidate) ? candidate : null
}

/** 下载压缩包的 URL（镜像优先，GitHub 兜底）。 */
function candidateUrls() {
  const platform = process.platform
  const arch = process.arch
  const asset = `electron-v${VERSION}-${platform}-${arch}.zip`
  return MIRRORS.map((mirror) =>
    mirror.includes('releases/download')
      ? `${mirror}v${VERSION}/${asset}`
      : `${mirror}${VERSION}/${asset}`,
  )
}

function run(command, args, timeoutMs = 180_000) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stderr }))
      else resolve(stdout)
    })
  })
}

/** 把 URL 下载到本地文件，带最简进度日志。 */
async function download(url, file, log) {
  const response = await fetch(url, { redirect: 'follow' })
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
  const total = Number(response.headers.get('content-length') ?? 0)
  let received = 0
  let lastReport = 0
  const stream = createWriteStream(file)
  const reader = response.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    received += value.byteLength
    if (total > 0 && received - lastReport > total / 10) {
      lastReport = received
      log?.('info', `下载 Electron ${Math.round((received / total) * 100)}%`)
    }
    if (!stream.write(Buffer.from(value))) {
      await new Promise((resolve) => stream.once('drain', resolve))
    }
  }
  await new Promise((resolve, reject) => {
    stream.end((error) => (error ? reject(error) : resolve()))
  })
  return received
}

/** 解压 zip 到目录。Windows 用 PowerShell，其余用系统 unzip。 */
async function extract(zip, dir) {
  mkdirSync(dir, { recursive: true })
  if (process.platform === 'win32') {
    await run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Expand-Archive -LiteralPath "${zip}" -DestinationPath "${dir}" -Force`,
    ])
    return
  }
  // macOS 的 ditto 能正确处理 .app 包里的符号链接与权限位，优先用它
  if (process.platform === 'darwin' && existsSync('/usr/bin/ditto')) {
    await run('/usr/bin/ditto', ['-x', '-k', zip, dir])
    return
  }
  if (existsSync('/usr/bin/unzip')) {
    await run('/usr/bin/unzip', ['-o', '-q', zip, '-d', dir])
    return
  }
  await run('unzip', ['-o', '-q', zip, '-d', dir])
}

/**
 * 确保 Electron 就位。已有则立即返回路径；缺失时启动一次后台下载并返回 null，
 * 调用方（插件）会在后续的重试里拿到路径。
 * @param {string} home DSH 主目录
 * @param {(level: string, message: string) => void} [log]
 * @returns {string | null}
 */
export function ensureElectron(home, log) {
  const existing = locate(home)
  if (existing) return existing

  if (!downloading) {
    downloading = (async () => {
      const dir = targetDir(home)
      const zip = join(tmpdir(), `electron-v${VERSION}-${process.platform}-${process.arch}.zip`)
      const urls = candidateUrls()
      let lastError = null
      for (const url of urls) {
        try {
          log?.('info', `开始下载 Electron ${VERSION}（${process.platform}-${process.arch}）：${url}`)
          await download(url, zip, log)
          await extract(zip, dir)
          lastError = null
          break
        } catch (error) {
          lastError = error
          log?.('warn', `从 ${url} 下载失败：${error.message}`)
        }
      }
      rmSync(zip, { force: true })
      if (lastError) throw lastError
      const exe = join(dir, relativeExecutable())
      if (!existsSync(exe)) throw new Error('解压完成但没找到 Electron 可执行文件')
      try {
        await fs.chmod(exe, 0o755)
      } catch {
        /* 权限改不动就算了，通常本来就带 +x */
      }
      log?.('info', `Electron 就绪：${exe}`)
      return exe
    })()
      .catch((error) => {
        log?.('error', `Electron 准备失败：${error.message}`)
        return null
      })
      .finally(() => {
        downloading = null
      })
  }
  return null
}

/** 供外部排查：报告当前解析到的事实（不触发下载）。 */
export function electronStatus(home) {
  const exe = locate(home)
  return {
    version: VERSION,
    executable: exe,
    installed: Boolean(exe),
    bytes: exe ? safeSize(exe) : 0,
  }
}

function safeSize(file) {
  try {
    return statSync(file).size
  } catch {
    return 0
  }
}
