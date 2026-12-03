# pi-freehand

**English** · [简体中文](README.zh-CN.md)

[Freehand](https://github.com/microsoft/FreeHand) ([paper](https://arxiv.org/abs/2612.02442)) mode for [Pi](https://github.com/earendil-works/pi).

Gives the model a ~200-word prompt, Pi's built-in `bash` tool, an append-only editable `transcript.jsonl`, and a per-turn resource meter with `cache_read` / `cache_write` split. Auto-compaction is off by default.

> Works best with frontier models. For smaller models, switch back to normal Pi anytime with `/freehand off` or `Ctrl+Alt+F`.

## Install

```bash
pi install git:github.com/xiyanzhou/pi-freehand
```

Or try it for one session:

```bash
pi -e ./pi-freehand
```

## Usage

### Flags & Shortcut

```bash
pi --freehand      # start in Freehand mode
pi --no-freehand   # start in normal Pi mode
```

- `Ctrl+Alt+F` — toggle Freehand mode on/off

### Commands

| Command | Action |
|---|---|
| `/freehand` | Toggle Freehand mode on/off |
| `/freehand on` / `off` | Enable or disable Freehand mode |
| `/freehand status` | Show mode, tools, transcript path, cache hit rate, tokens, and cost |
| `/freehand meter` | Show the current one-line meter sent to the model |
| `/freehand inspect` | Browse active entries in `transcript.jsonl` |
| `/freehand edit` | Edit `transcript.jsonl` in Pi's editor |
| `/freehand path` | Print `transcript.jsonl` path |
| `/freehand revert` | Restore the last API-accepted transcript |
| `/freehand reset` | Resync `transcript.jsonl` to Pi's current branch |
| `/freehand compact [off\|overflow\|on]` | Set auto-compaction mode |
| `/freehand bar [on\|off]` | Toggle the Freehand footer bar |
| `/freehand prompt` | Print the active system prompt |

## Config

Add a `"pi-freehand"` block to `~/.pi/agent/settings.json` (or `.pi/settings.json` in trusted projects):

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

- `enabledByDefault`: enable Freehand on new sessions (`true`)
- `bashTimeoutSeconds`: default timeout passed to Pi's `bash` when omitted (`120`, `0` uses Pi default)
- `imageMaxBytes`: max image size in bytes for `path` attachments (`4000000`)
- `statusLine`: append the per-turn meter line (`true`)
- `autoCompaction`: `"off"` | `"overflow"` | `"on"` (`"off"`)
- `showWidget`: replace the TUI footer with the Freehand bar (`true`)
- `includeProjectContext`: append `AGENTS.md` / project context files to the prompt (`false`)
- `extraTools`: extra tool names to keep active alongside `bash` (`[]`)

## Dev

```bash
npm install
npm run check
```

## License

[MIT](LICENSE)
