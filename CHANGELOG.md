# Changelog

## [Unreleased]

### Changed

- Simplified extension architecture from 7 files to 4 focused modules (`index.ts`, `transcript.ts`, `meter.ts`, `ui.ts`), removing redundant state files, dead code, bespoke TUI inspector paging, and redundant commands/settings.
- Generalized the Freehand system prompt (removed the "coding agent" restriction) and tightened it to ~120 words (~48% fewer words), omitting the meter explanation when `statusLine` is disabled.
- Cut per-turn meter token overhead by ~65% via compact `[m]` notation (`r`/`w`/`u` cache split without redundant zeros) and attached tool-turn trailers directly onto the last `toolResult` (eliminating synthetic `user` messages between tool calls, keeping prompt caching warm, and preserving reasoning continuity).
- Compacted on-disk `transcript.jsonl` by unwrapping single-text-block arrays and omitting `"isError":false`, and fixed `bashExecution` entries marked `excludeFromContext` so they are skipped instead of sent to the LLM.

## [0.1.0] - 2026-12-04

### Added

- Initial release of `pi-freehand`, replicating Microsoft Research's Freehand mode natively inside Pi.
- Minimalist deterministic Freehand runtime prompt.
- Reuse of Pi's native built-in `bash` tool as the single active tool, restoring the previous toolset on toggle off.
- Append-only JSONL editable transcript (`transcript.jsonl`) with range replacement (`{"replaces":[start,end],...}`), single-`toolResult` pairing shorthand, local image path loading, sidecar signature preservation, pre-flight tool-pairing validation, and automatic revert.
- Cache-aware per-turn resource meter explicitly splitting cache read and cache write tokens.
- Default-off automatic compaction (`autoCompaction: "off" | "overflow" | "on"`).
- `/freehand` slash command suite, `Ctrl+Alt+F` shortcut, `--freehand` / `--no-freehand` CLI flags, unified English Freehand TUI footer bar, and edit/revert entry cards.
