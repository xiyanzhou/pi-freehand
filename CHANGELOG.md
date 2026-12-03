# Changelog

## [0.1.0] - 2026-12-04

### Added

- Initial release of `pi-freehand`, replicating Microsoft Research's Freehand mode natively inside Pi.
- Minimalist ~200-word deterministic Freehand runtime prompt (`extensions/prompt.ts`).
- Reuse of Pi's native built-in `bash` tool as the single active tool, preserving full compatibility with other Pi extensions and restoring the previous toolset on toggle off.
- Append-only JSONL editable transcript (`transcript.jsonl`) with range replacement (`{"replaces":[start,end],...}`), single-`toolResult` pairing shorthand, local image path loading, sidecar opaque signature preservation, pre-flight tool-pairing validation, and automatic revert via `.state/transcript.last_good.json`.
- Cache-aware per-turn resource meter explicitly splitting `cache_read` and `cache_write` tokens in both per-turn context and cumulative totals.
- Default-off automatic threshold/overflow compaction (`autoCompaction: "off" | "overflow" | "on"`).
- `/freehand` slash command suite with argument autocomplete, `Ctrl+Alt+F` shortcut, `--freehand` / `--no-freehand` CLI flags, unified English Freehand TUI footer bar, durable edit/revert cards, and interactive transcript inspector.
