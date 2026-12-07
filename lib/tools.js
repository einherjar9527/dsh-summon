/**
 * 悬浮助手能用的工具：联网搜索、抓网页、读本地文件。
 *
 * 都走宿主已有能力（`ctx.web`：复用 DSH 配置好的搜索/抓取提供方和凭据），
 * 不额外引入账号或 key。工具调用是「一次性、只读」的，不会改用户机器上的东西。
 */

import { exec } from 'node:child_process'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(exec)

const MAX_FETCH_CHARS = 8000
const MAX_FILE_CHARS = 60000
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_WRITE_CHARS = 200_000
const MAX_COMMAND_OUTPUT = 4000
const COMMAND_TIMEOUT_MS = 30_000

/** 这两个工具会改动用户机器，执行前必须拿到用户确认。 */
export const NEEDS_APPROVAL = new Set(['write_file', 'run_command'])

/** 暴露给模型的工具声明（JSON Schema 参数）。 */
export const TOOL_SCHEMAS = [
  {
    name: 'web_search',
    description:
      '联网搜索。当问题涉及最近发生的事、实时信息（新闻、价格、版本、天气）或你不确定的事实时使用。返回若干条结果（标题、链接、摘要）。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词，尽量具体' },
      },
      required: ['query'],
    },
  },
  {
    name: 'web_fetch',
    description: '抓取一个网页的正文纯文本。先用 web_search 找到链接，再用它读全文。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要抓取的 http(s) 地址' },
      },
      required: ['url'],
    },
  },
  {
    name: 'write_file',
    description:
      '把文本写入本地文件（覆盖原有内容，父目录不存在会自动创建）。用户明确要求保存、修改、生成文件时使用。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标文件的绝对路径，支持 ~ 开头' },
        content: { type: 'string', description: '要写入的完整文本内容' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'run_command',
    description:
      '在本机执行一条 shell 命令并返回输出（超时 30 秒）。用于查看系统状态、跑构建、列目录等。不要用它做需要交互输入的命令。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的命令' },
        cwd: { type: 'string', description: '工作目录，默认用户主目录' },
      },
      required: ['command'],
    },
  },
  {
    name: 'read_file',
    description:
      '读取本地文本文件的内容（最多 6 万字符）。用户提到本机某个文件、日志、配置、代码时使用。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件的绝对路径，支持 ~ 开头' },
      },
      required: ['path'],
    },
  },
]

function expandPath(path) {
  if (path.startsWith('~/')) return resolve(homedir(), path.slice(2))
  return isAbsolute(path) ? path : resolve(homedir(), path)
}

function formatSearch(result) {
  const lines = []
  if (result.content?.trim()) lines.push(result.content.trim())
  for (const [index, source] of (result.sources ?? []).entries()) {
    const parts = [`${index + 1}. ${source.title ?? source.url}`]
    parts.push(`   ${source.url}`)
    const summary = source.snippet ?? source.summary
    if (summary) parts.push(`   ${summary.replace(/\s+/g, ' ').slice(0, 400)}`)
    if (source.publishedAt) parts.push(`   发布时间：${source.publishedAt}`)
    lines.push(parts.join('\n'))
  }
  if (lines.length === 0) return '没有搜到结果'
  if (result.truncated) lines.push('（结果已被截断）')
  return lines.join('\n')
}

/**
 * 执行一个工具调用。
 * @param {object} ctx Cordis 上下文
 * @param {{name: string, arguments: string}} call 模型给出的调用
 * @param {{llmProvider?: string, signal?: AbortSignal}} options
 * @returns {Promise<{content: string, isError: boolean}>}
 */
export async function executeTool(ctx, call, options = {}) {
  let args
  try {
    args = call.arguments?.trim() ? JSON.parse(call.arguments) : {}
  } catch {
    return { content: `参数不是合法 JSON：${call.arguments}`, isError: true }
  }

  try {
    switch (call.name) {
      case 'web_search': {
        const web = ctx.get('web')
        if (!web) return { content: '当前 DSH 没有启用联网搜索', isError: true }
        const query = String(args.query ?? '').trim()
        if (!query) return { content: '缺少 query', isError: true }
        const result = await web.search(
          { query, maxResults: 5, ...(options.llmProvider ? { llmProvider: options.llmProvider } : {}) },
          options.signal,
        )
        return { content: formatSearch(result), isError: false }
      }
      case 'web_fetch': {
        const web = ctx.get('web')
        if (!web) return { content: '当前 DSH 没有启用抓取能力', isError: true }
        const url = String(args.url ?? '').trim()
        if (!/^https?:\/\//i.test(url)) return { content: 'url 必须是 http(s) 地址', isError: true }
        const result = await web.fetch({ url }, options.signal)
        const text = (result.body?.content ?? '').replace(/\n{3,}/g, '\n\n').trim()
        const head = `HTTP ${result.statusCode} · ${result.body?.kind ?? 'unknown'}`
        return {
          content: `${head}\n${text.slice(0, MAX_FETCH_CHARS)}${result.truncated || text.length > MAX_FETCH_CHARS ? '\n（内容已截断）' : ''}`,
          isError: result.statusCode >= 400,
        }
      }
      case 'read_file': {
        const target = expandPath(String(args.path ?? '').trim())
        const info = await stat(target)
        if (info.isDirectory()) return { content: `${target} 是目录，不是文件`, isError: true }
        if (info.size > MAX_FILE_BYTES) {
          return { content: `文件太大（${Math.round(info.size / 1024)}KB），超过 2MB 上限`, isError: true }
        }
        const buffer = await readFile(target)
        const sample = buffer.subarray(0, 4096)
        if (sample.includes(0)) return { content: `${target} 看起来是二进制文件`, isError: true }
        const text = buffer.toString('utf8')
        return {
          content: text.length > MAX_FILE_CHARS ? `${text.slice(0, MAX_FILE_CHARS)}\n（已截断）` : text,
          isError: false,
        }
      }
      case 'write_file': {
        const target = expandPath(String(args.path ?? '').trim())
        const content = String(args.content ?? '')
        if (content.length > MAX_WRITE_CHARS) {
          return { content: `内容太长（${content.length} 字符），超过 20 万字符上限`, isError: true }
        }
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, content, 'utf8')
        return { content: `已写入 ${target}（${content.length} 字符）`, isError: false }
      }
      case 'run_command': {
        const command = String(args.command ?? '').trim()
        if (!command) return { content: '缺少 command', isError: true }
        const cwd = args.cwd ? expandPath(String(args.cwd)) : homedir()
        try {
          const { stdout, stderr } = await run(command, {
            cwd,
            timeout: COMMAND_TIMEOUT_MS,
            maxBuffer: 4 * 1024 * 1024,
            shell: process.platform === 'win32' ? 'powershell.exe' : '/bin/zsh',
          })
          const output = [stdout, stderr].filter(Boolean).join('\n').trim()
          return {
            content: output
              ? `$ ${command}\n${output.slice(0, MAX_COMMAND_OUTPUT)}${output.length > MAX_COMMAND_OUTPUT ? '\n（输出已截断）' : ''}`
              : `$ ${command}\n（无输出，退出码 0）`,
            isError: false,
          }
        } catch (error) {
          const output = `${error?.stdout ?? ''}\n${error?.stderr ?? ''}`.trim()
          return {
            content: `$ ${command}\n退出码 ${error?.code ?? '?'}\n${output.slice(0, MAX_COMMAND_OUTPUT)}`,
            isError: true,
          }
        }
      }
      default:
        return { content: `未知工具：${call.name}`, isError: true }
    }
  } catch (error) {
    return { content: `${call.name} 执行失败：${error?.message ?? error}`, isError: true }
  }
}

/** 工具的可读名，用于给用户显示进度。 */
export function toolLabel(name) {
  switch (name) {
    case 'web_search':
      return '联网搜索'
    case 'web_fetch':
      return '读取网页'
    case 'read_file':
      return '读取文件'
    case 'write_file':
      return '写文件'
    case 'run_command':
      return '执行命令'
    default:
      return name
  }
}
