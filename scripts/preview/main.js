'use strict'

/**
 * 界面预览：在真实 Electron 里加载悬浮窗页面，用假的宿主消息喂数据，
 * 然后 capturePage 截一张 PNG。用来检查排版和流式渲染，不需要屏幕录制权限。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE <electron> scripts/preview
 */

const path = require('node:path')
const fs = require('node:fs')

const { app, BrowserWindow, ipcMain } = require('electron')

const OVERLAY = path.join(__dirname, '..', '..', 'runtime', 'overlay')
const OUT = path.join(__dirname, 'preview.png')

app.setPath('userData', path.join(__dirname, 'user-data'))

const ratioArg = process.argv.find((arg) => arg.startsWith('--ratio='))
const forcedRatio = ratioArg ? Number(ratioArg.slice('--ratio='.length)) : null
const sizeArg = process.argv.find((arg) => arg.startsWith('--size='))
const [winWidth, winHeight] = sizeArg
  ? sizeArg.slice('--size='.length).split('x').map(Number)
  : [780, 600]

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const ANSWER = [
  '这是 **Transformer** 里 Scaled Dot-Product Attention 的直觉解释：',
  '',
  '1. **Q / K / V 各司其职**：Query 是「我在找什么」，Key 是「我有什么」，Value 是「我能给什么」。',
  '2. **打分**：`score = QKᵀ / √d_k`，除以 √d_k 是为了避免点积随维度增大而方差爆炸。',
  '3. **归一化**：softmax 把分数变成权重，让每个位置拿到的注意力加起来为 1。',
  '',
  '一句话：**用 Query 去和所有 Key 做匹配，按匹配度加权求和 Value**。',
  '',
  '```python',
  'attn = softmax(Q @ K.T / math.sqrt(d_k)) @ V',
  '```',
].join('\n')

const SHOT_ANSWER = [
  '这是 `TypeError: Cannot read properties of undefined (reading \'map\')`，意思是调用 `map` 的那个值是 `undefined`。',
  '',
  '常见原因：',
  '',
  '1. **数据还没到**：`data.items.map(...)` 执行时 `data.items` 仍是初始值',
  '2. **字段名不一致**：接口返回的是 `list`，代码里写成了 `items`',
  '3. **层级多看/少看了一层**：`res.data` 可能已经解包过',
  '',
  '先打一行 `console.log(data)` 确认结构，再用 `data.items ?? []` 兜底。',
].join('\n')

const ipcCalls = []
ipcMain.handle('overlay:ask', async (_event, request) => {
  ipcCalls.push({ channel: 'ask', request })
  return { ok: true, id: 'preview' }
})
ipcMain.handle('overlay:hide', () => true)
ipcMain.handle('overlay:copy', () => true)
ipcMain.handle('overlay:new-conversation', () => {
  ipcCalls.push({ channel: 'new-conversation' })
  return { conversationId: 'preview' }
})
ipcMain.handle('overlay:open-config', () => '')
ipcMain.handle('overlay:permissions', () => ({ accessibility: true, screen: 'granted' }))
ipcMain.handle('overlay:request-permission', () => ({ ok: true }))
ipcMain.handle('overlay:model', () => null)
ipcMain.handle('overlay:cancel', () => {
  ipcCalls.push({ channel: 'cancel' })
  return true
})
ipcMain.handle('overlay:capture-screenshot', () => {
  ipcCalls.push({ channel: 'capture-screenshot' })
  return true
})
ipcMain.handle('overlay:capture-region', () => {
  ipcCalls.push({ channel: 'capture-region' })
  return true
})
ipcMain.handle('overlay:set-input-height', () => ({ inputHeight: 0 }))
ipcMain.handle('overlay:set-ephemeral', (_event, value) => {
  ipcCalls.push({ channel: 'set-ephemeral', value })
  return { ephemeral: Boolean(value) }
})
ipcMain.handle('overlay:set-pin', (_event, value) => {
  ipcCalls.push({ channel: 'set-pin', value })
  return { pinned: Boolean(value) }
})

app.whenReady().then(async () => {
  if (process.platform === 'darwin' && app.dock) app.dock.hide()

  const win = new BrowserWindow({
    width: winWidth,
    height: winHeight,
    show: true,
    useContentSize: true,
    frame: false,
    transparent: true,
    resizable: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(OVERLAY, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  })

  ipcMain.on('overlay:resize', (_event, height) => {
    const bounds = win.getBounds()
    const next = Math.max(132, Math.min(620, Math.round(height)))
    win.setBounds({ x: bounds.x, y: bounds.y, width: bounds.width, height: next })
  })

  await win.loadFile(path.join(OVERLAY, 'index.html'))
  await sleep(250)

  win.webContents.send('overlay:open', {
    context: {
      frontApp: 'Safari',
      windowTitle: 'Attention Is All You Need · 笔记',
      selection: '缩放点积注意力为什么要除以根号 d_k？',
      clipboard: null,
      screenshot: false,
    },
    config: { hotkey: 'CommandOrControl+Shift+E', attachScreenshot: false, captureSelection: true },
    permissions: { accessibility: true, screen: 'granted' },
    conversationId: 'preview',
  })

  // 加 --light 时模拟 DSH 浅色主题下发
  if (process.argv.includes('--light')) win.webContents.send('theme:apply', {
    palette: {
      bg: '#ffffff',
      bgSoft: '#f3f4f6',
      ink: '#17181c',
      muted: '#6b7280',
      line: 'rgba(0,0,0,0.10)',
      accent: '#3b6cf0',
      danger: '#d6463b',
      mode: 'light',
    },
  })

  // 走真实发送路径：填输入框 → 点发送（会清空输入框、插入用户气泡）
  await sleep(300)

  if (forcedRatio !== null) {
    await win.webContents.executeJavaScript(`(() => {
      const messages = document.getElementById('messages').getBoundingClientRect().height
      const prompt = document.getElementById('prompt')
      const available = messages + prompt.getBoundingClientRect().height
      prompt.style.height = Math.round(available * ${forcedRatio}) + 'px'
      return true
    })()`)
    await sleep(150)
  }

  const shotMode = process.argv.includes('--with-screenshot')
  const question = shotMode ? '这个报错是什么意思？' : '缩放点积注意力为什么要除以根号 d_k？'
  const answerText = shotMode ? SHOT_ANSWER : ANSWER

  await win.webContents.executeJavaScript(`
    (() => {
      const box = document.getElementById('prompt')
      box.value = ${JSON.stringify(question)}
      box.dispatchEvent(new Event('input'))
      document.getElementById('send').click()
      return true
    })()
  `)
  await sleep(300)

  // 逐块喂，模拟真实流式输出
  const step = 12
  const stopMode = process.argv.includes('--stop-state')
  const stopAt = stopMode ? Math.floor(answerText.length * 0.45) : answerText.length

  const feed = async (from, to) => {
    for (let index = from; index < to; index += step) {
      win.webContents.send('stream:delta', { id: 'preview', text: answerText.slice(index, index + step) })
      await sleep(28)
    }
  }

  await feed(0, stopAt)

  if (stopMode) {
    // 生成到一半：滚动到顶部让提问完整可见，然后截图（发送键此时是中断键）
    await sleep(250)
    await win.webContents.executeJavaScript(
      "(() => { const m = document.getElementById('messages'); if (m) m.scrollTop = 0; return true })()",
    )
    await sleep(150)
    const stopImage = await win.webContents.capturePage()
    fs.writeFileSync(path.join(__dirname, 'preview-stop.png'), stopImage.toPNG())
    console.log('stop-state written')
  }

  await feed(stopAt, answerText.length)
  win.webContents.send('stream:done', { id: 'preview', usage: { inputTokens: 1200, outputTokens: 210 } })
  await sleep(200)

  if (shotMode) {
    win.webContents.send('overlay:screenshot', { region: true })
    // 等提示文字自己淡出，只留「已附带截图」徽章
    await sleep(3300)
  }

  const geometry = await win.webContents.executeJavaScript(`(() => {
    const box = (sel) => {
      const node = document.querySelector(sel)
      if (!node) return null
      const rect = node.getBoundingClientRect()
      return { top: Math.round(rect.top), height: Math.round(rect.height) }
    }
    return {
      viewport: [innerWidth, innerHeight],
      card: box('#app'),
      messages: box('#messages'),
      grip: box('#grip'),
      prompt: box('#prompt'),
      footer: box('footer'),
      buttons: ['send', 'shot', 'new'].map((id) => {
        const button = document.getElementById(id)
        const icon = button?.querySelector('svg')
        if (!button || !icon) return { id, missing: true }
        const b = button.getBoundingClientRect()
        const i = icon.getBoundingClientRect()
        return {
          id,
          button: { w: Math.round(b.width), h: Math.round(b.height), cx: +(b.left + b.width / 2).toFixed(1), cy: +(b.top + b.height / 2).toFixed(1) },
          icon: { w: Math.round(i.width), h: Math.round(i.height), cx: +(i.left + i.width / 2).toFixed(1), cy: +(i.top + i.height / 2).toFixed(1) },
        }
      }),
    }
  })()`)
  console.log(`geometry ${JSON.stringify(geometry)}`)

  const hoverArg = process.argv.find((arg) => arg.startsWith('--hover='))
  if (hoverArg) {
    const id = hoverArg.slice('--hover='.length)
    await win.webContents.executeJavaScript(
      "(() => {" +
        `const node = document.getElementById('${id}');` +
        "if (!node) return false;" +
        "node.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));" +
        "return true;" +
        "})()",
    )
    await sleep(500)
    const tip = await win.webContents.executeJavaScript(
      "(() => {" +
        "const t = document.getElementById('tooltip');" +
        "const r = t.getBoundingClientRect();" +
        "return { hidden: t.hidden, text: t.textContent, rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)] };" +
        "})()",
    )
    console.log('tooltip-debug ' + JSON.stringify(tip))
  }

  if (process.argv.includes('--fill-input')) {
    await win.webContents.executeJavaScript(
      "(() => {" +
        "const box = document.getElementById('prompt');" +
        "box.value = '阿斯顿发阿斯顿发阿斯顿发阿斯顿发爱上阿斯顿发阿斯顿发阿斯顿发阿斯顿发阿斯顿发爱上阿斯顿发';" +
        "box.dispatchEvent(new Event('input'));" +
        "box.scrollTop = box.scrollHeight;" +
        "return true;" +
        "})()",
    )
    await sleep(200)
    const box = await win.webContents.executeJavaScript(
      "(() => {" +
        "const b = document.getElementById('prompt');" +
        "return { value: b.value.slice(0, 6), height: b.style.height, scrollHeight: b.scrollHeight, clientHeight: b.clientHeight, cap: window.__cap };" +
        "})()",
    )
    console.log('fill-debug ' + JSON.stringify(box))
  }

  if (process.argv.includes('--mode-test')) {
    const read = () => win.webContents.executeJavaScript(
      "(() => {" +
        "const b = document.getElementById('mode');" +
        "return { ephemeral: b.classList.contains('ephemeral'), memory: b.classList.contains('memory'), label: b.getAttribute('aria-label') };" +
        "})()",
    )
    const before = await read()
    await win.webContents.executeJavaScript("document.getElementById('mode').click(); true")
    await sleep(200)
    const afterOnce = await read()
    await win.webContents.executeJavaScript("document.getElementById('mode').click(); true")
    await sleep(200)
    const afterTwice = await read()
    console.log('mode-test ' + JSON.stringify({ before, afterOnce, afterTwice }))
  }

  if (process.argv.includes('--click-test')) {
    await win.webContents.executeJavaScript(
      "document.getElementById('mode').click();" +
        "document.getElementById('pin').click();" +
        "document.getElementById('shot').click();" +
        "document.getElementById('new').click();" +
        'true',
    )
    await sleep(400)
    console.log('ipc-calls ' + JSON.stringify(ipcCalls.map((call) => call.channel)))

    const hitTest = await win.webContents.executeJavaScript(
      "(() => {" +
        "const report = {};" +
        "for (const id of ['mode','pin','shot','new','send']) {" +
        "  const node = document.getElementById(id);" +
        "  const style = getComputedStyle(node);" +
        "  report[id] = {" +
        "    appRegion: style.getPropertyValue('-webkit-app-region')," +
        "    title: node.title," +
        "    disabled: node.disabled," +
        "  };" +
        "}" +
        "return report;" +
        "})()",
    )
    console.log('hit-test ' + JSON.stringify(hitTest))
  }

  const image = await win.webContents.capturePage()
  fs.writeFileSync(OUT, image.toPNG())
  console.log(`preview written: ${OUT}`)
  app.quit()
})

app.on('window-all-closed', () => app.quit())
