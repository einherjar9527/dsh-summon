/**
 * dsh-summon 的浏览器半边：在「设置」里注册一个和「通用 / 模型 / 插件」平级的页签。
 *
 * 只做一件事：渲染两个选项，通过宿主注册的 `/dsh-summon/options` 路由读写插件配置。
 * 不在页面里存状态、不碰别的插件的 DOM。
 */

window.__ModuleLoader__.load({
  id: 'dsh-summon',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useState } = React

    const ROUTE = '/dsh-summon/options'
    const THEME_ROUTE = '/dsh-summon/theme'

    /** 把 CSS 颜色解析成 0-1 亮度，用来判断当前是浅色还是深色。 */
    function luminance(color) {
      if (typeof color !== 'string') return 0
      const hex = color.trim().match(/^#([0-9a-f]{3,8})$/i)
      if (hex) {
        const value = hex[1]
        const expand = value.length <= 4 ? value.split('').map((c) => c + c).join('') : value
        const r = parseInt(expand.slice(0, 2), 16) / 255
        const g = parseInt(expand.slice(2, 4), 16) / 255
        const b = parseInt(expand.slice(4, 6), 16) / 255
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
      }
      const rgb = color.trim().match(/rgba?\(([^)]+)\)/i)
      if (rgb) {
        const parts = rgb[1].split(/[,/\s]+/).filter(Boolean).map(Number)
        if (parts.length >= 3 && parts.every((n) => Number.isFinite(n))) {
          return (0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2]) / 255
        }
      }
      return 0
    }

    /** 读 DSH 当前主题的计算后色值——主题变量已经被解析成具体颜色，直接拿来用。 */
    function readPalette() {
      const styles = getComputedStyle(document.documentElement)
      const read = (name) => styles.getPropertyValue(name).trim()
      const base = read('--dsw-alias-bg-base')
      return {
        bg: read('--dsw-alias-bg-overlay') || base,
        bgSoft: read('--dsw-alias-bg-layer-2') || read('--dsw-alias-bg-layer-1'),
        ink: read('--dsw-alias-label-primary'),
        muted: read('--dsw-alias-label-secondary'),
        line: read('--dsw-alias-border-l1'),
        accent: read('--dsw-alias-brand-primary'),
        danger: read('--dsw-alias-state-error-primary'),
        mode: luminance(base) < 0.5 ? 'dark' : 'light',
      }
    }

    function pushTheme() {
      try {
        const palette = readPalette()
        if (!palette.ink) return
        void fetch(THEME_ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(palette),
        }).catch(() => {})
      } catch {
        /* 主题读取失败就保持宿主默认色 */
      }
    }

    const rowStyle = {
      display: 'flex',
      alignItems: 'flex-start',
      gap: 12,
      padding: '14px 0',
      borderBottom: '1px solid var(--border-primary-default, rgba(128,128,128,0.2))',
    }

    const labelStyle = { display: 'flex', flexDirection: 'column', gap: 3, flex: 1 }
    const titleStyle = { fontSize: 13.5, fontWeight: 600 }
    const descStyle = { fontSize: 12, opacity: 0.62, lineHeight: 1.6 }

    function Toggle({ checked, onChange, disabled }) {
      return h('input', {
        type: 'checkbox',
        checked,
        disabled,
        onChange: (event) => onChange(event.target.checked),
        style: { width: 16, height: 16, marginTop: 2, cursor: disabled ? 'default' : 'pointer' },
      })
    }

    function SummonSettings() {
      const [state, setState] = useState({ loading: true, saving: false, error: null, notice: null })
      const [includeClipboard, setIncludeClipboard] = useState(true)
      const [hideOnCapture, setHideOnCapture] = useState(true)
      const [inputFontSize, setInputFontSize] = useState(13)
      const [inputRatio, setInputRatio] = useState(20)
      const [screenshotMode, setScreenshotMode] = useState('region')
      const [extraPrompt, setExtraPrompt] = useState('')
      const [hotkey, setHotkey] = useState('')
      const [hotkeyError, setHotkeyError] = useState(null)

      useEffect(() => {
        let alive = true
        fetch(ROUTE, { headers: { accept: 'application/json' } })
          .then((response) => response.json())
          .then((data) => {
            if (!alive) return
            setHotkey(typeof data.hotkey === 'string' ? data.hotkey : '')
            setIncludeClipboard(data.includeClipboard !== false)
            setHideOnCapture(data.hideOnCapture !== false)
            setInputFontSize(typeof data.inputFontSize === 'number' ? data.inputFontSize : 13)
            setInputRatio(typeof data.inputRatio === 'number' ? data.inputRatio : 20)
            setScreenshotMode(data.screenshotMode === 'full' ? 'full' : 'region')
            setExtraPrompt(typeof data.extraPrompt === 'string' ? data.extraPrompt : '')
            setState({ loading: false, saving: false, error: null, notice: null })
          })
          .catch((error) => {
            if (!alive) return
            setState({ loading: false, saving: false, error: String(error?.message ?? error), notice: null })
          })
        return () => {
          alive = false
        }
      }, [])

      const save = useCallback(async (patch) => {
        setState((prev) => ({ ...prev, saving: true, error: null, notice: null }))
        try {
          const response = await fetch(ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(patch),
          })
          const data = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`)
          setState({ loading: false, saving: false, error: null, notice: '已保存' })
        } catch (error) {
          setState({ loading: false, saving: false, error: String(error?.message ?? error), notice: null })
        }
      }, [])

      const saveHotkey = useCallback(() => {
        const value = hotkey.trim()
        if (!value) {
          setHotkeyError('不能为空')
          return
        }
        const parts = value.split('+').map((part) => part.trim())
        if (parts.some((part) => part.length === 0)) {
          setHotkeyError('格式不对，例如 CommandOrControl+Shift+E')
          return
        }
        setHotkeyError(null)
        void save({ hotkey: value })
      }, [hotkey, save])

      const status = state.error
        ? h('div', { style: { fontSize: 12, color: 'var(--status-danger-default, #ff7b72)', marginTop: 10 } }, state.error)
        : state.notice
          ? h('div', { style: { fontSize: 12, opacity: 0.6, marginTop: 10 } }, state.notice)
          : null

      return h(
        'div',
        { style: { maxWidth: 620, padding: '4px 2px' } },
        h('div', { style: { fontSize: 15, fontWeight: 650, marginBottom: 4 } }, 'Summon'),
        h(
          'div',
          { style: { fontSize: 12.5, opacity: 0.62, lineHeight: 1.65, marginBottom: 8 } },
          '按 ⌘⇧E 随时唤出的桌面助手。这里控制发给模型的内容；热键、窗口大小等在 ~/.dsh/summon/config.json。',
        ),
        h(
          'div',
          { style: { ...rowStyle, flexDirection: 'column', alignItems: 'stretch' } },
          h('span', { style: titleStyle }, '全局热键'),
          h(
            'span',
            { style: { ...descStyle, marginBottom: 8 } },
            'Electron accelerator 语法，例如 CommandOrControl+Shift+E（macOS 上 Command 即 ⌘）。改完助手会重启一次。',
          ),
          h('input', {
            type: 'text',
            value: hotkey,
            disabled: state.loading || state.saving,
            placeholder: 'CommandOrControl+Shift+E',
            onChange: (event) => setHotkey(event.target.value),
            onBlur: saveHotkey,
            style: {
              padding: '8px 10px',
              borderRadius: 8,
              border: `1px solid ${hotkeyError ? 'var(--status-danger-default, #ff7b72)' : 'var(--border-primary-default, rgba(128,128,128,0.3))'}`,
              background: 'transparent',
              color: 'inherit',
              font: 'inherit',
              fontSize: 12.5,
              maxWidth: 320,
            },
          }),
          hotkeyError
            ? h(
                'span',
                { style: { fontSize: 12, color: 'var(--status-danger-default, #ff7b72)', marginTop: 6 } },
                hotkeyError,
              )
            : null,
        ),
        h(
          'div',
          { style: rowStyle },
          h(
            'div',
            { style: labelStyle },
            h('span', { style: titleStyle }, '截图方式'),
            h('span', { style: descStyle }, '热键二次按下和截图按钮共用这个设置。框选可自由拖一个区域，Esc 取消。'),
          ),
          h(
            'select',
            {
              value: screenshotMode,
              disabled: state.loading || state.saving,
              onChange: (event) => {
                const value = event.target.value === 'full' ? 'full' : 'region'
                setScreenshotMode(value)
                void save({ screenshotMode: value })
              },
              style: {
                padding: '6px 8px',
                borderRadius: 8,
                border: '1px solid var(--border-primary-default, rgba(128,128,128,0.3))',
                background: 'transparent',
                color: 'inherit',
                font: 'inherit',
                fontSize: 12.5,
              },
            },
            h('option', { value: 'region' }, '自由框选'),
            h('option', { value: 'full' }, '整屏'),
          ),
        ),
        h(
          'div',
          { style: rowStyle },
          h(
            'div',
            { style: labelStyle },
            h('span', { style: titleStyle }, '输入区高度上限'),
            h('span', { style: descStyle }, '10–50%。输入框默认贴合文字高度，超过这个上限才出现滚动；拖过分隔线后改为固定高度。'),
          ),
          h('input', {
            type: 'number',
            min: 10,
            max: 50,
            step: 1,
            value: inputRatio,
            disabled: state.loading || state.saving,
            onChange: (event) => setInputRatio(Number(event.target.value)),
            onBlur: () => {
              const clamped = Math.min(50, Math.max(10, Math.round(Number(inputRatio) || 20)))
              setInputRatio(clamped)
              void save({ inputRatio: clamped })
            },
            style: {
              width: 72,
              padding: '6px 8px',
              borderRadius: 8,
              border: '1px solid var(--border-primary-default, rgba(128,128,128,0.3))',
              background: 'transparent',
              color: 'inherit',
              font: 'inherit',
              fontSize: 12.5,
            },
          }),
        ),
        h(
          'div',
          { style: rowStyle },
          h(
            'div',
            { style: labelStyle },
            h('span', { style: titleStyle }, '输入框字号'),
            h('span', { style: descStyle }, '11–20 px。只影响悬浮窗输入框，不影响回答正文。'),
          ),
          h('input', {
            type: 'number',
            min: 11,
            max: 20,
            step: 1,
            value: inputFontSize,
            disabled: state.loading || state.saving,
            onChange: (event) => setInputFontSize(Number(event.target.value)),
            onBlur: () => {
              const clamped = Math.min(20, Math.max(11, Math.round(Number(inputFontSize) || 13)))
              setInputFontSize(clamped)
              void save({ inputFontSize: clamped })
            },
            style: {
              width: 72,
              padding: '6px 8px',
              borderRadius: 8,
              border: '1px solid var(--border-primary-default, rgba(128,128,128,0.3))',
              background: 'transparent',
              color: 'inherit',
              font: 'inherit',
              fontSize: 12.5,
            },
          }),
        ),
        h(
          'div',
          { style: rowStyle },
          h(
            'div',
            { style: labelStyle },
            h('span', { style: titleStyle }, '截图时隐藏自身'),
            h(
              'span',
              { style: descStyle },
              '开启后截图前会把悬浮窗变透明，截图里看不到它；关闭则截进去（想连窗口一起截时用）。',
            ),
          ),
          h(Toggle, {
            checked: hideOnCapture,
            disabled: state.loading || state.saving,
            onChange: (value) => {
              setHideOnCapture(value)
              void save({ hideOnCapture: value })
            },
          }),
        ),
        h(
          'div',
          { style: rowStyle },
          h(
            'div',
            { style: labelStyle },
            h('span', { style: titleStyle }, '把剪贴板内容作为上下文'),
            h(
              'span',
              { style: descStyle },
              '关闭后不再读取剪贴板：既不会发给模型，悬浮窗顶部也不会出现剪贴板内容。选中文字、前台应用信息不受影响。',
            ),
          ),
          h(Toggle, {
            checked: includeClipboard,
            disabled: state.loading || state.saving,
            onChange: (value) => {
              setIncludeClipboard(value)
              void save({ includeClipboard: value })
            },
          }),
        ),
        h(
          'div',
          { style: { ...rowStyle, borderBottom: 'none', flexDirection: 'column', alignItems: 'stretch' } },
          h('span', { style: titleStyle }, '追加要求'),
          h(
            'span',
            { style: { ...descStyle, marginBottom: 8 } },
            '追加在系统提示之后，例如「回答控制在 200 字内」。留空表示不追加。',
          ),
          h('textarea', {
            value: extraPrompt,
            rows: 3,
            disabled: state.loading || state.saving,
            placeholder: '回答控制在 200 字内',
            onChange: (event) => setExtraPrompt(event.target.value),
            onBlur: () => void save({ extraPrompt }),
            style: {
              width: '100%',
              boxSizing: 'border-box',
              resize: 'vertical',
              padding: '8px 10px',
              borderRadius: 8,
              border: '1px solid var(--border-primary-default, rgba(128,128,128,0.3))',
              background: 'transparent',
              color: 'inherit',
              font: 'inherit',
              fontSize: 12.5,
              lineHeight: 1.6,
            },
          }),
        ),
        h(
          'div',
          { style: { marginTop: 18, paddingTop: 14, borderTop: '1px solid var(--border-primary-default, rgba(128,128,128,0.2))' } },
          h('div', { style: { fontSize: 13.5, fontWeight: 600, marginBottom: 6 } }, '快捷键与操作'),
          h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '6px 14px', fontSize: 12.5, lineHeight: 1.7 } },
            ...[
              ['Enter', '发送'],
              ['Shift + Enter', '换行'],
              ['Esc', '关闭弹窗'],
              ['点截图按钮', '用系统框选自由截取一块区域，Esc 取消'],
              ['再按一次热键', '整屏截取，挂到这次提问上'],
              ['生成时点发送键', '立即中断，已生成的部分保留'],
              ['拖动分隔线', '把输入框固定成你拖的高度（默认是贴合文字自动伸缩）'],
              ['鼠标悬浮图标', '约 250ms 后显示该按钮的说明'],
              ['↗ 图标', '把当前对话带进 DSH 的新会话，自动切过去并收起弹窗'],
              ['⌘C', '复制最后一条回答（有选中内容时复制选中部分）'],
            ].flatMap(([key, desc]) => [
              h('span', { key: `k-${key}`, style: { opacity: 0.62, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' } }, key),
              h('span', { key: `v-${key}` }, desc),
            ]),
          ),
        ),
        status,
      )
    }

    /** 把浏览器半边的状态回传给宿主日志，便于排查。 */
    const report = (message, level = 'info') => {
      try {
        void fetch('/dsh-summon/client-log', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ message, level }),
        }).catch(() => {})
      } catch {
        /* 上报失败不影响功能 */
      }
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        report('浏览器半边已加载 v1.0.0')

        // 悬浮窗里点「带进 DSH」后，宿主会挂起一个待打开的会话 id；
        // 这里轮询取走并切过去。客户端是唯一能切换主面板会话的地方。
        ctx.effect(() => {
          let stopped = false
          const poll = async () => {
            if (stopped) return
            try {
              const response = await fetch('/dsh-summon/pending-open', {
                headers: { accept: 'application/json' },
              })
              if (response.ok) {
                const data = await response.json()
                if (data?.sessionId) {
                  const sessionId = data.sessionId
                  report(`收到待打开会话 ${sessionId}`)
                  const workspace = ctx.get('uiWorkspace')
                  if (!workspace?.openSession) {
                    report('客户端没有 uiWorkspace.openSession', 'warn')
                  } else {
                    // 会话刚建好时前端的列表可能还没刷新，失败就等一下再试
                    const attempt = (left) => {
                      try {
                        workspace.openSession(sessionId)
                        report(`已打开会话 ${sessionId}`)
                      } catch (error) {
                        if (left > 0) {
                          setTimeout(() => attempt(left - 1), 900)
                        } else {
                          report(`打开会话失败：${error?.message ?? error}`, 'warn')
                        }
                      }
                    }
                    await new Promise((resolve) => setTimeout(resolve, 600))
                    attempt(2)
                  }
                }
              }
            } catch (error) {
              report(`轮询失败：${error?.message ?? error}`, 'warn')
            }
            if (!stopped) setTimeout(poll, 1500)
          }
          void poll()
          return () => {
            stopped = true
          }
        }, 'dsh-summon.open-poller')

        // 主题同步：DSH 换主题/改字号时，把最新色板推给悬浮窗
        ctx.effect(() => {
          let timer = null
          const schedule = () => {
            if (timer) clearTimeout(timer)
            timer = setTimeout(pushTheme, 120)
          }
          const observer = new MutationObserver(schedule)
          observer.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['class', 'style', 'data-theme', 'data-mode'],
          })
          const media = window.matchMedia('(prefers-color-scheme: dark)')
          media.addEventListener('change', schedule)
          schedule()
          return () => {
            observer.disconnect()
            media.removeEventListener('change', schedule)
            if (timer) clearTimeout(timer)
          }
        }, 'dsh-summon.theme-sync')

        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: 'summon', order: 60, label: 'Summon' },
            SummonSettings,
          ),
        )
      },
    }
  },
})
