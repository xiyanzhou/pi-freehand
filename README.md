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

### Features & Engineering Optimizations

- **~200-word deterministic system prompt**: Purely descriptive of the runtime loop with zero behavioral rules or workflow templates. Byte-identical across turns so provider prompt caches stay warm.
- **Reuses Pi's native built-in `bash` tool**: Zero redundant shell reimplementation. Keeps Pi's native `timeout` parameter, process termination, output truncation, TUI streaming, and full compatibility with other Pi extensions (e.g., `pi-zh-cn`, SSH/sandbox wrappers). Only `bash` is active in Freehand mode; toggling OFF restores your exact previous toolset.
- **Append-only JSONL editable context (`transcript.jsonl`) with range replacement**:
  - Instead of asking the model to rewrite multi-megabyte JSON arrays in place (which frequently breaks quotes/brackets on long tasks), `transcript.jsonl` stores one compact JSON object with a monotonically increasing integer `id` per line.
  - To prune or summarize entries `15..28`, the model simply appends **one line** (`O(appended bytes)` — zero full-file rewrites!):
    ```bash
    echo '{"replaces":[15,28],"role":"user","content":"Summary of turns 15-28: fixed parser cache bug; tests pass."}' >> /path/to/transcript.jsonl
    ```
  - **Single `toolResult` shorthand**: `{"replaces":[15,15],"content":"Build succeeded (0 warnings)."}` automatically inherits `role`, `toolCallId`, and `toolName` so tool pairing stays valid.
  - **Drop shorthand**: Omit `content` (`{"replaces":[15,28]}`) to delete entries outright.
  - **Image viewing shorthand**: Append `{"role":"user","content":[{"type":"image","path":"screenshot.png"}]}` (or base64 `data` + `mimeType`, OpenAI `input_image`, or Anthropic `source`).
  - **Token-saving sidecar metadata**: Opaque `thinkingSignature` / `thoughtSignature` blobs, `usage`, and tool `details` are stripped from `transcript.jsonl` into `.state/meta-by-id.json` and losslessly reattached to untouched entries before API calls — keeping `transcript.jsonl` lean while preserving prompt caching and reasoning continuity.
  - **Crash-proof validation & auto-revert**: Pre-flight `toolCall`/`toolResult` pairing checks reject broken appends and truncate only the invalid tail; if an API call still rejects an edited transcript, `pi-freehand` automatically reverts to `.state/transcript.last_good.json`.
  - **Strict role-alternation safety**: Coalesces adjacent user messages at provider projection time for strict endpoints (Anthropic, DeepSeek Reasoner) without altering earlier cached prefixes.
- **Cache-aware per-turn resource meter (`cache_read` / `cache_write` split)**:
  - Appended as a compact one-liner after every turn:
    ```text
    [harness] turn 4 | ctx 58,420/200,000 (cache_read 54,200, cache_write 3,900, uncached 320) | total in 182,400 (read 148,100, write 32,800) out 4,120 | $0.241 | 2.6m
    ```
  - Exposing `cache_read` and `cache_write` explicitly lets frontier models immediately see prompt-cache economics and prune noisy tail outputs rather than invalidating a warm cached prefix.
- **Model-managed memory (auto-compaction OFF by default)**: Suppresses Pi's automatic threshold/overflow compaction by default while keeping manual `/compact` working (configurable to `off | overflow | on`).
- **Native Pi TUI polish**: Footer status badge (`✎ freehand`), optional visual context fill bar widget, collapsible durable cards when the model curates context or views images, and an interactive `/freehand inspect` viewer.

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

### 核心特性与效率优化

- **约 200 词极简系统提示词（零行为规则）**：只客观说明运行循环、编辑方式与仪表盘格式，不夹带任何冗长模板。系统提示词跨轮次完全确定性不变，保障 Prompt Cache 稳定命中。
- **直接复用 Pi 原生内置 `bash` 工具**：不重复造轮子，完全保留 Pi 原生 `bash` 的动态 `timeout` 参数、进程终止、输出截断与流式渲染，与 `pi-zh-cn`、SSH/沙箱等其他插件零冲突。开启 Freehand 时只激活 `bash`，关闭时无损恢复原来的全部工具集。
- **追加式 JSONL 可编辑上下文（`transcript.jsonl` + 区间替换 `replaces: [start, end]`）**：
  - 彻底告别在几 MB 历史记录上原地重写整个 JSON 数组（容易改坏引号、换行或漏括号而浪费轮次）。`transcript.jsonl` 每行一条带递增整数 `id` 的精简 JSON。
  - 模型想把第 15～28 轮的冗长排查日志压成摘要，只需往文件末尾 **追加一行 JSON**（`O(追加字节数)`，完全不重写前文）：
    ```bash
    echo '{"replaces":[15,28],"role":"user","content":"15-28 轮排查总结：定位并修复了缓存键冲突，测试全部通过。"}' >> /path/to/transcript.jsonl
    ```
  - **单条 `toolResult` 快捷裁剪**：写 `{"replaces":[15,15],"content":"构建成功（0 警告）"}` 时若省略 `role`，自动继承原条目的 `toolCallId` 与 `toolName`，绝不破坏工具调用配对。
  - **直接丢弃区间**：省略 `content`（`{"replaces":[15,28]}`）即可直接移除该区间。
  - **快捷看图**：追加 `{"role":"user","content":[{"type":"image","path":"screenshot.png"}]}` 即可在下一轮看到本地图片（同样兼容 base64 `data` + `mimeType`、OpenAI `input_image`、Anthropic `source` 格式）。
  - **Sidecar 元数据剥离**：体积庞大的加密 `thinkingSignature` / `thoughtSignature`、`usage`、`details` 存放在 `.state/meta-by-id.json`，不写入 `transcript.jsonl`，减少模型查看日志时的 Token 消耗，同时在发往模型前对未修改条目无损还原，保持缓存和推理连续性。
  - **防崩校验 + 自动回滚**：发请求前先校验 JSON 合法性与 `toolCall`/`toolResult` 配对，出错只截断刚追加的无效尾部、绝不破坏历史；即使上游 API 拒收修改后的上下文，也会自动回滚到 `.state/transcript.last_good.json` 并告知模型原因。
  - **严格交替角色兼容**：发往模型前自动合并相邻的 `user` 消息，完美兼容 DeepSeek Reasoner、Anthropic 等对角色交替有严格要求的接口，同时不破坏已缓存前缀。
- **缓存感知单行 Meter（明确拆分 `cache_read` 与 `cache_write`）**：
  - 每轮结束后自动追加一行极简遥测：
    ```text
    [harness] turn 4 | ctx 58,420/200,000 (cache_read 54,200, cache_write 3,900, uncached 320) | total in 182,400 (read 148,100, write 32,800) out 4,120 | $0.241 | 2.6m
    ```
  - 把本轮与累计的 `cache_read`（缓存命中）和 `cache_write`（新建缓存）拆开展示，前沿模型一眼就能看出“改前面会打穿缓存”，从而自觉优先裁剪尾部刚产生的脏数据，直接省下真金白银的 API 账单。
- **默认关闭自动压缩（由模型自管理记忆）**：默认拦截 Pi 的阈值/溢出自动压缩，仍保留手动 `/compact`（支持通过配置或命令切换 `off | overflow | on`）。
- **原生 Pi TUI 体验**：底部状态徽章（`✎ freehand`）、可选的上下文进度条 Widget、模型裁剪上下文或看图时的折叠卡片，以及 `/freehand inspect` 交互式上下文浏览器。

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
