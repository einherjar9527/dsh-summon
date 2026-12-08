# Summon

Summon 是 DeepSeek Harness（DSH）的桌面插件。按下全局热键，可以在任意应用上方打开一个悬浮助手窗口；对话复用 DSH 已配置的模型与凭据，不需要另外填写 API Key。

![悬浮窗](docs/screenshot.png)

## 功能

| 能力 | 说明 |
|---|---|
| 全局热键 | 默认 `⌘⇧E`，可在设置页修改；在任意应用内可用 |
| 悬浮窗 | 无边框、置顶，失焦自动淡出收起；`Esc` 或 `⌘W` 隐藏窗口。可拖动边缘调整大小并记住 |
| 对话 | 用户消息靠右、回答靠左；发送后清空输入框，支持连续追问 |
| 流式输出 | 生成过程中逐字显示；右下角按钮可中断，保留已生成内容 |
| 截图提问 | 点击相机按钮使用系统框选截取区域；窗口已打开时再按热键则截取整屏（可在设置页切换） |
| 联网查询 | 需要实时信息时调用 `web_search` / `web_fetch`，使用 DSH 已配置的搜索提供方 |
| 读取文件 | 通过 `read_file` 读取本地文件内容 |
| 写文件 / 执行命令 | 每次执行前弹出确认框，拒绝或超时则不执行 |
| 带进 DSH | 右上角 ↗ 将当前对话写入一个新的 DSH 会话，并切换到该会话继续对话 |
| 临时 / 记忆会话 | 默认「临时」不保留上下文；切到「记忆」后，下次打开继续上次的对话 |
| 钉住 | 钉住后窗口失焦不收起 |
| 主题 | 悬浮窗配色取自 DSH 当前主题，切换主题后同步更新 |

## 安装

```bash
dsh plugin install dsh-summon
```

重启 DSH 后生效。也可以从本地目录安装（目录中包含 `package.json`）。

首次启动时会准备 Electron：如果 `$DSH_HOME/electron` 已存在则直接复用，否则下载约 100 MB 到该目录。下载失败时插件无法启动，重试或手动放置 Electron 后可用。

## 权限

| 能力 | 需要 | 缺失时 |
|---|---|---|
| 热键、悬浮窗、剪贴板 | 无 | — |
| 截图 | 屏幕录制 | 截图不可用，文字提问不受影响 |
| 写文件 / 执行命令 | 插件内确认框 | 拒绝后不执行 |

macOS 的授权对象是 `~/.dsh/electron/Electron.app`，在「系统设置 → 隐私与安全性 → 屏幕录制」中添加。授权后重启一次 DSH。

## 配置

设置 → 左侧导航 **Summon**：

| 字段 | 默认 | 作用 |
|---|---|---|
| `hotkey` | `CommandOrControl+Shift+E` | 全局热键，Electron accelerator 语法 |
| `screenshotMode` | `region` | 截图方式：自由框选 / 整屏 |
| `inputRatio` | 20 | 输入框高度上限，占分割区域百分比（10–50） |
| `inputFontSize` | 13 | 输入框字号（11–20 px） |
| `hideOnCapture` | true | 截图时将窗口设为透明，避免拍进截图 |
| `includeClipboard` | true | 将剪贴板内容作为上下文 |
| `extraPrompt` | 空 | 追加在系统提示之后的要求 |

本地状态文件 `~/.dsh/summon/config.json` 由插件自动维护，记录窗口尺寸、输入框高度和上次的模式，一般不需要手动修改。

## 快捷键与操作

| 操作 | 效果 |
|---|---|
| `⌘⇧E` | 呼出 / 收起；窗口已打开时按下则截图 |
| `Enter` / `Shift+Enter` | 发送 / 换行 |
| `Esc`、`⌘W` | 隐藏窗口（不退出助手） |
| 拖动分隔线 | 调整并记住输入框高度 |
| 拖动窗口边缘 | 调整并记住窗口大小 |
| `⌘C` | 复制最后一条回答；有选中内容时复制选中部分 |
| `↗` | 将当前对话带进新的 DSH 会话 |

## 已知限制

- 一次提问最多进行一轮工具调用，还不是完整的多轮 agent
- macOS 上功能完整；热键、窗口、剪贴板与模型链路是跨平台代码，但平台适配集中在 `runtime/overlay/context.js`，Windows 与 Linux 目前是最小实现
- 没有 Dock 图标、菜单栏图标或应用菜单；退出方式是禁用插件或退出 DSH
- 首次启动需要准备 Electron，离线环境下不可用

## 数据与隐私

| 内容 | 位置 | 说明 |
|---|---|---|
| 会话历史（记忆模式） | `~/.dsh/summon/history.json` | 临时模式不写入 |
| 配置与窗口状态 | `~/.dsh/summon/config.json` | 本地文件 |
| 发送给模型的内容 | — | 提问、剪贴板（可关闭）、可选截图；不采集前台应用与窗口标题 |
| 写操作 | — | 写文件 / 执行命令前逐次确认 |

## 卸载

在 DSH 插件页移除 `dsh-summon`。如需清空本地数据：

```bash
rm -rf ~/.dsh/summon
```

## 开发

```bash
node scripts/smoke.mjs                 # 单独启动助手，验证热键注册与协议
env -u ELECTRON_RUN_AS_NODE ~/.dsh/electron/Electron.app/Contents/MacOS/Electron scripts/preview --size=460x360
```

`scripts/preview` 不安装插件也能渲染悬浮窗并截图，用于检查排版与交互。

## License

[MIT](LICENSE)
