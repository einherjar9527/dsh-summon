#!/usr/bin/env node
/**
 * 悬浮助手的独立冒烟测试：不装插件，直接拉起 Electron 助手，看它能不能
 *   1. 起进程、载入页面、建托盘、注册热键、起回调端口
 *   2. 发出 ready 协议行（带 port / token / hotkey）
 * 然后主动结束进程。
 *
 * 用法：node scripts/smoke.mjs [--keep]
 *   --keep  打印 ready 后继续跑 8 秒，方便手动按热键看窗口
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const helperDir = join(here, '..', 'runtime', 'overlay')
const PREFIX = 'dsh-summon:'
const keep = process.argv.includes('--keep')

const RELATIVE = {
  darwin: join('Electron.app', 'Contents', 'MacOS', 'Electron'),
  win32: 'electron.exe',
  linux: 'electron',
}

function findElectron() {
  const explicit = process.env.DSH_SUMMON_ELECTRON
  if (explicit && existsSync(explicit)) return explicit
  const candidate = join(
    process.env.DSH_HOME || join(homedir(), '.dsh'),
    'electron',
    RELATIVE[process.platform] ?? 'electron',
  )
  return existsSync(candidate) ? candidate : null
}

const electron = findElectron()
if (!electron) {
  console.error('找不到 Electron，先跑一次插件让它下载，或用 DSH_SUMMON_ELECTRON 指路径')
  process.exit(1)
}

console.log(`[smoke] Electron: ${electron}`)
console.log(`[smoke] Helper:   ${helperDir}`)

const env = {
  ...process.env,
  DSH_SUMMON_HOST_PID: String(process.pid),
  DSH_SUMMON_HOME: join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'summon'),
  ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
}
delete env.ELECTRON_RUN_AS_NODE

const child = spawn(electron, [helperDir], {
  cwd: process.env.DSH_HOME || join(homedir(), '.dsh'),
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
})

let ready = false
let buffer = ''

child.stdout.setEncoding('utf8')
child.stdout.on('data', (chunk) => {
  buffer += chunk
  let index = buffer.indexOf('\n')
  while (index >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    index = buffer.indexOf('\n')
    if (!line) continue
    if (!line.startsWith(PREFIX)) {
      console.log(`[stdout] ${line}`)
      continue
    }
    const message = JSON.parse(line.slice(PREFIX.length))
    console.log(`[proto]  ${JSON.stringify(message)}`)
    if (message.t === 'ready') {
      ready = true
      if (!keep) {
        console.log('[smoke] 拿到 ready，2 秒后结束进程')
        setTimeout(() => shutdown(0), 2000)
      }
    }
  }
})

child.stderr.setEncoding('utf8')
child.stderr.on('data', (chunk) => {
  for (const line of String(chunk).split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (/DevTools|Secure coding|IMKCFRunLoop/.test(trimmed)) continue
    console.log(`[stderr] ${trimmed}`)
  }
})

child.on('error', (error) => {
  console.error(`[smoke] 起进程失败：${error.message}`)
  process.exit(1)
})

child.on('exit', (code, signal) => {
  console.log(`[smoke] 助手退出 code=${code} signal=${signal}`)
  process.exit(ready ? 0 : 1)
})

const guard = setTimeout(() => {
  if (!ready) {
    console.error('[smoke] 10 秒内没等到 ready，判定失败')
    shutdown(1)
  }
}, 10_000)
guard.unref()

function shutdown(code) {
  try {
    child.kill('SIGTERM')
  } catch {
    /* 忽略 */
  }
  setTimeout(() => {
    try {
      child.kill('SIGKILL')
    } catch {
      /* 忽略 */
    }
    process.exit(code)
  }, 1500).unref()
  if (code === 0) setTimeout(() => process.exit(0), 3000).unref()
}
