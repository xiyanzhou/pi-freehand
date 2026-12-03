# pi-freehand

<p align="center">
  <b><a href="#english">English</a></b> · <b><a href="#简体中文">简体中文</a></b>
</p>

A [Pi](https://github.com/earendil-works/pi) extension that replicates Microsoft Research's **[Freehand](https://github.com/microsoft/FreeHand)** harness mode ([*Freehand: The Bitter Lesson Comes to Agent Harnesses*](https://arxiv.org/abs/2612.02442)) natively inside Pi — engineered for minimal token overhead, prompt-cache preservation, and rock-solid long-horizon context curation.

---

<a id="english"></a>

## English

### Philosophy

Mainstream coding-agent harnesses wrap frontier models in heavy scaffolding: long rule-filled system prompts, dozens of overlapping preset tools, rigid timeouts, and automatic threshold compaction. Freehand flips that design:

> **Give a frontier model a ~200-word runtime description, one shell tool, its own editable memory, and a resource meter — and leave every other decision to the model.**

> [!NOTE]
> Freehand shines with **frontier reasoning models** (e.g., Claude Opus / GPT-6 / Gemini 4 / DeepSeek V4 Pro class). For smaller or weaker models, toggle back to standard Pi anytime with `/freehand off` or `Ctrl+Alt+F`.

### Installation

```bash
# Install from GitHub
pi install git:github.com/xiyanzhou/pi-freehand

# Or try for one session without installing
pi -e ./pi-freehand

# Or install a local checkout
pi install ./pi-freehand
```

### Usage

#### CLI Flags

```bash
pi --freehand       # Force Freehand mode ON at startup
pi --no-freehand    # Force standard Pi mode at startup (overrides enabledByDefault)
```

#### Keyboard Shortcut

- `Ctrl+Alt+F` — Toggle Freehand mode ON / OFF (restores all previous tools cleanly)

#### Slash Commands

| Command | Description |
|---|---|
| `/freehand` or `/freehand toggle` | Toggle Freehand mode ON / OFF |
| `/freehand on` / `/freehand off` | Explicitly enable or disable Freehand mode |
| `/freehand status` | Show mode, active tools, transcript path, cache hit rate, tokens, and cost |
| `/freehand meter` | Show the exact one-line meter string seen by the model |
| `/freehand inspect` | Open interactive TUI inspector for active `transcript.jsonl` entries |
| `/freehand edit` | Open `transcript.jsonl` in Pi's editor and apply edits immediately |
| `/freehand path` | Print `transcript.jsonl` and session workspace paths |
| `/freehand revert` | Revert `transcript.jsonl` to `.state/transcript.last_good.json` |
| `/freehand reset` | Resync `transcript.jsonl` back to Pi's unedited branch |
| `/freehand compact [off\|overflow\|on]` | View or set auto-compaction policy for this session |
| `/freehand widget [on\|off]` | Toggle the Freehand context meter bar widget |
| `/freehand prompt` | Preview the active ~200-word Freehand system prompt |
| `/freehand help` | Show command summary |

### Configuration

Configure under `"pi-freehand"` in `~/.pi/agent/settings.json` (global) or `.pi/settings.json` (project-local, loaded only when the project is trusted):

```json
{
  "pi-freehand": {
    "enabledByDefault": true,
    "bashTimeoutSeconds": 120,
    "imageMaxBytes": 4000000,
    "statusLine": true,
    "autoCompaction": "off",
    "showWidget": true,
    "includeProjectContext": false,
    "extraTools": []
  }
}
```

| Key | Default | Description |
|---|---|---|
| `enabledByDefault` | `true` | Start new sessions in Freehand mode unless `--no-freehand` or session history overrides it |
| `bashTimeoutSeconds` | `120` | Default timeout (seconds) passed to Pi's built-in `bash` when the model omits `timeout` (`0` = Pi default) |
| `imageMaxBytes` | `4000000` | Maximum image file size in bytes when loading images via `path` in `transcript.jsonl` |
| `statusLine` | `true` | Append the one-line cache-aware meter after every turn |
| `autoCompaction` | `"off"` | `"off"` (suppress threshold & overflow), `"overflow"` (suppress threshold only), or `"on"` (Pi default) |
| `showWidget` | `true` | Display the compact Freehand context fill bar above the editor in TUI mode |
| `includeProjectContext` | `false` | Append loaded `AGENTS.md` / context files to the Freehand prompt (off by default to keep prompt minimal) |
| `extraTools` | `[]` | Additional tool names to keep active alongside `bash` |

### Development

```bash
npm install
npm run check   # TypeScript typecheck + Node test suite
```

---

<a id="简体中文"></a>

## 简体中文

**pi-freehand** 在 [Pi](https://github.com/earendil-works/pi) 中原生复刻了微软研究院的 **[Freehand](https://github.com/microsoft/FreeHand)** 模式（论文 [*Freehand: The Bitter Lesson Comes to Agent Harnesses*](https://arxiv.org/abs/2612.02442)），并围绕**极限省 Token、Prompt Cache 命中率保护和长任务稳定运行**做了深度工程优化。

### 核心理念

主流编码代理框架往往内置了大量“预设脚手架”：动辄数千字的行为规范系统提示词、几十个功能重叠的工具、写死的超时与固定阈值自动压缩。Freehand 的理念正好相反：

> **只给前沿模型一段约 200 词的极简运行说明、一个 Shell 工具、一份它自己可编辑的上下文文件，以及每轮一条资源仪表盘——把其余所有决策权交还给模型。**

> [!NOTE]
> Freehand 模式最适合**前沿推理模型**（如 Claude Opus / GPT-6 / Gemini 4 / DeepSeek V4 Pro 等）。使用较弱或小参数模型时，可随时通过 `/freehand off` 或 `Ctrl+Alt+F` 切回标准 Pi 模式。

### 安装

```bash
# 从 GitHub 安装
pi install git:github.com/xiyanzhou/pi-freehand

# 或单次临时试用（不写入配置）
pi -e ./pi-freehand

# 或从本地目录安装
pi install ./pi-freehand
```

### 使用方式

#### 启动参数

```bash
pi --freehand       # 强制开启 Freehand 模式启动
pi --no-freehand    # 强制以标准 Pi 模式启动（覆盖 enabledByDefault）
```

#### 快捷键

- `Ctrl+Alt+F` — 一键切换 Freehand 模式开关（关闭时自动恢复原有全部工具）

#### 斜杠命令

| 命令 | 说明 |
|---|---|
| `/freehand` 或 `/freehand toggle` | 切换 Freehand 模式开/关 |
| `/freehand on` / `/freehand off` | 显式开启或关闭 Freehand 模式 |
| `/freehand status` | 查看当前模式、激活工具、上下文路径、缓存命中率、Token 与费用统计 |
| `/freehand meter` | 查看模型看到的精确单行 Meter 文本 |
| `/freehand inspect` | 打开 TUI 交互式浏览器查看 `transcript.jsonl` 当前生效条目 |
| `/freehand edit` | 在编辑器中手动编辑 `transcript.jsonl` 并立即生效 |
| `/freehand path` | 显示 `transcript.jsonl` 与会话目录路径 |
| `/freehand revert` | 回滚 `transcript.jsonl` 到最近一次被 API 接受的快照 |
| `/freehand reset` | 将 `transcript.jsonl` 重置同步为 Pi 当前分支原始消息 |
| `/freehand compact [off\|overflow\|on]` | 查看或设置当前会话的自动压缩策略 |
| `/freehand widget [on\|off]` | 切换输入框上方的上下文进度条 Widget |
| `/freehand prompt` | 预览当前生效的约 200 词 Freehand 系统提示词 |
| `/freehand help` | 查看命令速查表 |

### 配置项

在 `~/.pi/agent/settings.json`（全局）或 `.pi/settings.json`（项目本地，仅在项目受信任时生效）中配置 `"pi-freehand"`：

```json
{
  "pi-freehand": {
    "enabledByDefault": true,
    "bashTimeoutSeconds": 120,
    "imageMaxBytes": 4000000,
    "statusLine": true,
    "autoCompaction": "off",
    "showWidget": true,
    "includeProjectContext": false,
    "extraTools": []
  }
}
```

| 配置键 | 默认值 | 说明 |
|---|---|---|
| `enabledByDefault` | `true` | 新会话是否默认启用 Freehand 模式（可被 `--no-freehand` 或会话历史覆盖） |
| `bashTimeoutSeconds` | `120` | 模型调用 Pi 内置 `bash` 未指定 `timeout` 时的默认超时秒数（设为 `0` 表示使用 Pi 默认值） |
| `imageMaxBytes` | `4000000` | 通过 `transcript.jsonl` 的 `path` 快捷方式加载本地图片时的最大字节数 |
| `statusLine` | `true` | 每轮结束后是否向模型追加单行缓存感知资源 Meter |
| `autoCompaction` | `"off"` | 自动压缩策略：`"off"`（禁用阈值与溢出自动压缩）、`"overflow"`（仅允许溢出兜底）、`"on"`（沿用 Pi 默认） |
| `showWidget` | `true` | 是否在 TUI 输入框上方展示紧凑的上下文进度条 Widget |
| `includeProjectContext` | `false` | 是否将项目 `AGENTS.md` 等上下文文件附加到 Freehand 提示词中（默认关闭以保持极简） |
| `extraTools` | `[]` | 除 `bash` 外额外保持激活的工具名列表 |

### 本地开发与测试

```bash
npm install
npm run check   # 运行 TypeScript 类型检查 + Node 单元测试与集成测试
```

---

## Credits & License

Inspired by Microsoft Research's [Freehand](https://github.com/microsoft/FreeHand) ([arXiv:2612.02442](https://arxiv.org/abs/2612.02442)).  
Built for [Pi Coding Agent](https://github.com/earendil-works/pi).

Licensed under the [MIT License](LICENSE).
