/**
 * TUI components for pi-freehand:
 * - Unified English Freehand footer bar (replaces Pi's built-in / localized footer cleanly
 *   when Freehand mode is active, avoiding stacked duplicate bars).
 * - Durable collapsible TUI entry cards for context edits, image views, and auto-reverts.
 * - Interactive transcript inspector (/freehand inspect).
 */

import { homedir } from "node:os";
import { relative } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Box, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { buildMeterBar, formatCompactTokens, formatFillPercent, formatInt } from "./meter.ts";
import type { ActiveEntry, TranscriptManager } from "./transcript.ts";
import type { AutoCompactionMode, FreehandMeta, TranscriptEditEvent, TranscriptRevertEvent } from "./types.ts";

export const STATUS_KEY = "freehand";
export const WIDGET_KEY = "freehand-meter";
export const EDIT_ENTRY_TYPE = "freehand-edit";
export const REVERT_ENTRY_TYPE = "freehand-revert";

export interface FreehandFooterState {
	enabled: boolean;
	showBar: boolean;
	autoCompaction: AutoCompactionMode;
	meta: FreehandMeta | null;
}

export interface RenderFooterLineInput {
	width: number;
	cwd: string;
	gitBranch: string | null;
	sessionName: string | undefined;
	model: Model<any> | undefined;
	thinkingLevel: string | undefined;
	availableProviderCount: number;
	extensionStatuses: ReadonlyMap<string, string>;
	fallbackContextTokens: number;
	state: FreehandFooterState;
	theme: Theme;
}

function formatBytes(bytes: number): string {
	if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(2)} MB`;
	if (bytes >= 1_024) return `${(bytes / 1_024).toFixed(1)} KB`;
	return `${bytes} B`;
}

/** Shorten paths under the user's home directory to ~/... for compact footer display. */
function shortenHomePath(cwd: string): string {
	const home = homedir();
	if (!home) return cwd;
	if (cwd === home) return "~";
	const rel = relative(home, cwd);
	if (rel && !rel.startsWith("..") && !rel.startsWith("/")) {
		return `~/${rel}`;
	}
	return cwd;
}

/** Format a left-aligned and right-aligned pair onto one terminal row within `width`. */
function composeSplitRow(left: string, right: string, width: number, rightDim: (s: string) => string): string {
	let leftText = left;
	let leftW = visibleWidth(leftText);
	if (leftW > width) {
		leftText = truncateToWidth(leftText, width, "…");
		leftW = visibleWidth(leftText);
	}
	if (!right) return leftText;

	const availRight = width - leftW - 2;
	if (availRight <= 0) return leftText;

	const rightTrunc = truncateToWidth(right, availRight, "");
	const rightStyled = rightDim(rightTrunc);
	const gap = Math.max(1, width - leftW - visibleWidth(rightStyled));
	return `${leftText}${" ".repeat(gap)}${rightStyled}`;
}

/**
 * Pure renderer for the unified 2-line English Freehand TUI footer bar.
 *
 * Line 1: `✎ Freehand  ~/path (branch) · session-name           (provider) model • thinking`
 * Line 2: `▏░░░░░░░░░░░░░ 4.7k/1.00M (0.5%) · T5 · ↑4.2k ↓1.6k · cache r:3.3k (71%) w:0 · $0.003   self-ctx`
 * Line 3 (only if other extensions set statuses): rendered extension statuses.
 */
export function renderFreehandFooterLines(input: RenderFooterLineInput): string[] {
	const { width, theme, state } = input;
	const m = state.meta;

	// ---- Line 1: Freehand badge + cwd/branch/session (left) & model/thinking (right) ---- //
	const badge = theme.fg("accent", theme.bold("✎ Freehand"));
	let loc = shortenHomePath(input.cwd);
	if (input.gitBranch) loc += ` (${input.gitBranch})`;
	if (input.sessionName) loc += ` · ${input.sessionName}`;
	const line1Left = `${badge}  ${theme.fg("muted", loc)}`;

	let modelLabel = input.model?.id ?? "no-model";
	if (input.model?.reasoning) {
		const tl = input.thinkingLevel || "off";
		modelLabel = `${modelLabel} • ${tl}`;
	}
	let line1Right = modelLabel;
	if (input.availableProviderCount > 1 && input.model) {
		const withProvider = `(${input.model.provider}) ${modelLabel}`;
		if (visibleWidth(line1Left) + 2 + visibleWidth(withProvider) <= width) {
			line1Right = withProvider;
		}
	}
	const line1 = composeSplitRow(line1Left, line1Right, width, (s) => theme.fg("dim", s));

	// ---- Line 2: Context progress bar + turn + I/O + split cache + cost (left) & ctx mode (right) ---- //
	const windowTokens = m?.contextWindow ?? input.model?.contextWindow ?? null;
	const isEstimate = m?.contextEstimate !== null && m?.contextEstimate !== undefined;
	const ctxTokens = isEstimate
		? m!.contextEstimate!
		: m && m.lastContextTokens > 0
			? m.lastContextTokens
			: input.fallbackContextTokens;
	const ratio = windowTokens && windowTokens > 0 ? Math.max(0, Math.min(1, ctxTokens / windowTokens)) : null;
	const pctStr = formatFillPercent(ratio);

	const barColor =
		ratio !== null && ratio >= 0.85 ? "error" : ratio !== null && ratio >= 0.6 ? "warning" : "accent";
	const bar = theme.fg(barColor, buildMeterBar(ratio, 14));

	const tokText = `${isEstimate ? "~" : ""}${formatCompactTokens(ctxTokens)}`;
	const winText = windowTokens ? `/${formatCompactTokens(windowTokens)}` : "";
	const pctPart = pctStr ? ` (${pctStr})` : "";
	let ctxSegment = `${bar} ${theme.fg(barColor, tokText)}${theme.fg("dim", `${winText}${pctPart}`)}`;

	if (isEstimate && m?.lastEditDeltaPercent !== null && m?.lastEditDeltaPercent !== undefined) {
		const sign = m.lastEditDeltaPercent > 0 ? "+" : "";
		const deltaCol = m.lastEditDeltaPercent < 0 ? "success" : "warning";
		ctxSegment += ` ${theme.fg(deltaCol, `${sign}${m.lastEditDeltaPercent}%`)}`;
	}

	const segments: string[] = [ctxSegment];

	if (m && m.turn > 0) {
		segments.push(theme.fg("muted", `T${m.turn}`));
	}

	if (m && (m.inputTokens > 0 || m.outputTokens > 0)) {
		segments.push(theme.fg("dim", `↑${formatCompactTokens(m.inputTokens)} ↓${formatCompactTokens(m.outputTokens)}`));
	}

	if (m && (m.lastContextTokens > 0 || m.cacheReadTokens > 0 || m.cacheWriteTokens > 0)) {
		// Show latest turn's split cache_read / cache_write when available, with hit percentage.
		const rTok = m.lastContextTokens > 0 ? m.lastCacheReadTokens : m.cacheReadTokens;
		const wTok = m.lastContextTokens > 0 ? m.lastCacheWriteTokens : m.cacheWriteTokens;
		const denom = m.lastContextTokens > 0 ? m.lastContextTokens : m.inputTokens;
		const hitPct = denom > 0 ? Math.round((rTok / denom) * 100) : 0;
		const hitColor = hitPct >= 60 ? "success" : hitPct >= 25 ? "muted" : "dim";
		segments.push(
			`${theme.fg("dim", "cache ")}${theme.fg(hitColor, `r:${formatCompactTokens(rTok)} (${hitPct}%)`)}${theme.fg("dim", ` w:${formatCompactTokens(wTok)}`)}`,
		);
	}

	if (m && m.costKnown && m.costUsd > 0) {
		segments.push(theme.fg("muted", `$${m.costUsd.toFixed(m.costUsd >= 10 ? 2 : 3)}`));
	}

	if (m && m.transcriptEdits > 0) {
		segments.push(theme.fg("accent", `${m.transcriptEdits} edit${m.transcriptEdits === 1 ? "" : "s"}`));
	}

	const sep = theme.fg("dim", " · ");
	const line2Left = segments.join(sep);

	const compactLabel =
		state.autoCompaction === "off"
			? "self-ctx"
			: state.autoCompaction === "overflow"
				? "overflow-ctx"
				: "auto-compact";
	const line2 = composeSplitRow(line2Left, compactLabel, width, (s) => theme.fg("dim", s));

	const lines = [line1, line2];

	// Preserve status texts published by other extensions (ignoring our own key if any).
	const otherStatuses = Array.from(input.extensionStatuses.entries())
		.filter(([k]) => k !== STATUS_KEY)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([, text]) => text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim())
		.filter((t) => t.length > 0);
	if (otherStatuses.length > 0) {
		lines.push(truncateToWidth(otherStatuses.join("  "), width, theme.fg("dim", "…")));
	}

	return lines;
}

/** Controller managing the unified Freehand footer bar lifecycle without flickering or leaking listeners. */
export class FreehandChromeController {
	private footerInstalled = false;
	private triggerRender: (() => void) | undefined;

	/** Sync TUI/RPC chrome to the latest Freehand state. */
	public sync(ctx: ExtensionContext, getState: () => FreehandFooterState): void {
		if (!ctx.hasUI) return;
		const state = getState();

		// Always clear the legacy above-editor widget so there is never a duplicate bar.
		ctx.ui.setWidget(WIDGET_KEY, undefined);

		if (!state.enabled) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			if (this.footerInstalled) {
				this.uninstallFooter(ctx);
			}
			return;
		}

		// In TUI mode with the Freehand bar enabled, replace the existing footer with ONE unified English bar.
		if (ctx.mode === "tui" && state.showBar) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			if (!this.footerInstalled) {
				this.installFooter(ctx, getState);
			} else {
				this.triggerRender?.();
			}
			return;
		}

		// Fallback (RPC mode or when /freehand bar off): restore default footer and show compact status badge.
		if (this.footerInstalled) {
			this.uninstallFooter(ctx);
		}
		this.updateCompactStatusBadge(ctx, state);
	}

	/** Re-assert the Freehand footer after later-loaded extensions (e.g. pi-zh-cn) finish session_start. */
	public assertFooterOwnership(ctx: ExtensionContext, getState: () => FreehandFooterState): void {
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		const state = getState();
		if (!state.enabled || !state.showBar) return;
		ctx.ui.setWidget(WIDGET_KEY, undefined);
		ctx.ui.setStatus(STATUS_KEY, undefined);
		this.installFooter(ctx, getState);
	}

	/** Force an immediate redraw of the active Freehand footer without reinstalling it. */
	public requestRender(): void {
		this.triggerRender?.();
	}

	/** Tear down references cleanly on session shutdown. */
	public dispose(): void {
		this.footerInstalled = false;
		this.triggerRender = undefined;
	}

	private installFooter(ctx: ExtensionContext, getState: () => FreehandFooterState): void {
		this.footerInstalled = true;
		ctx.ui.setFooter((tui, theme, footerData) => {
			const unsubBranch = footerData.onBranchChange(() => tui.requestRender());
			const request = () => tui.requestRender();
			this.triggerRender = request;

			return {
				dispose: () => {
					unsubBranch();
					if (this.triggerRender === request) {
						this.triggerRender = undefined;
					}
				},
				invalidate() {},
				render(width: number): string[] {
					const state = getState();
					const fallbackTokens =
						state.meta && (state.meta.lastContextTokens > 0 || state.meta.contextEstimate !== null)
							? 0
							: (ctx.getContextUsage()?.tokens ?? 0);

					return renderFreehandFooterLines({
						width,
						cwd: ctx.cwd,
						gitBranch: footerData.getGitBranch(),
						sessionName: ctx.sessionManager.getSessionName(),
						model: ctx.model,
						thinkingLevel: ctx.thinkingLevel,
						availableProviderCount: footerData.getAvailableProviderCount(),
						extensionStatuses: footerData.getExtensionStatuses(),
						fallbackContextTokens: fallbackTokens,
						state,
						theme,
					});
				},
			};
		});
	}

	private uninstallFooter(ctx: ExtensionContext): void {
		this.footerInstalled = false;
		this.triggerRender = undefined;
		ctx.ui.setFooter(undefined);
	}

	private updateCompactStatusBadge(ctx: ExtensionContext, state: FreehandFooterState): void {
		const m = state.meta;
		if (!m) {
			ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("accent", "✎ freehand"));
			return;
		}
		const ctxTokens = m.contextEstimate ?? m.lastContextTokens;
		const ratio = m.contextWindow && m.contextWindow > 0 ? Math.max(0, Math.min(1, ctxTokens / m.contextWindow)) : null;
		const pct = formatFillPercent(ratio);
		const parts = ["✎ freehand"];
		if (m.turn > 0) parts.push(`T${m.turn}`);
		if (ctxTokens > 0) {
			const tokStr = `${m.contextEstimate !== null ? "~" : ""}${formatCompactTokens(ctxTokens)}`;
			parts.push(pct ? `${tokStr} (${pct})` : tokStr);
		}
		if (m.transcriptEdits > 0) {
			parts.push(`${m.transcriptEdits} edit${m.transcriptEdits === 1 ? "" : "s"}`);
		}
		const color = ratio !== null && ratio >= 0.85 ? "error" : ratio !== null && ratio >= 0.6 ? "warning" : "accent";
		ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg(color, parts.join(" · ")));
	}
}

/** Register durable TUI entry renderers for Freehand context edits and automatic reverts. */
export function registerFreehandEntryRenderers(pi: ExtensionAPI): void {
	pi.registerEntryRenderer<TranscriptEditEvent>(EDIT_ENTRY_TYPE, (entry, { expanded, keyHint }, theme) => {
		const data = entry.data;
		if (!data) {
			return new Text(theme.fg("accent", "✦ Freehand context edited"), 0, 0);
		}

		const box = new Box(1, 0, (text) => theme.bg("customMessageBg", text));

		if (data.viewedImages && data.viewedImages.length > 0) {
			const imgs = data.viewedImages
				.map((img) => {
					const dims = img.width && img.height ? `${img.width}×${img.height}, ` : "";
					return `${dims}${img.kb} KB`;
				})
				.join(" · ");
			box.addChild(
				new Text(
					`${theme.fg("accent", "✦ ")}${theme.bold("Model viewed image")} ${theme.fg("muted", `(${imgs})`)}`,
					0,
					0,
				),
			);
			return box;
		}

		const itemSummary = `${data.itemsBefore} → ${data.itemsAfter} items`;
		let tokenPart = "";
		if (data.tokensBefore && data.tokensAfterEst !== null) {
			const pct = Math.round(((data.tokensAfterEst - data.tokensBefore) / data.tokensBefore) * 100);
			const sign = pct > 0 ? "+" : "";
			const deltaColor = pct < 0 ? "success" : pct > 0 ? "warning" : "muted";
			tokenPart =
				`  ·  ~${formatCompactTokens(data.tokensBefore)} → ~${formatCompactTokens(data.tokensAfterEst)} ` +
				theme.fg(deltaColor, `(${sign}${pct}%)`);
		}

		const rangePart =
			data.ranges.length > 0
				? theme.fg("dim", `  [${data.ranges.map(([s, e]) => `${s}..${e}`).join(", ")}]`)
				: "";

		const expandHint = !expanded ? theme.fg("dim", `  (${keyHint("app.tools.expand", "details")})`) : "";

		box.addChild(
			new Text(
				`${theme.fg("accent", "✦ ")}${theme.bold("Context curated")}  ${theme.fg("muted", itemSummary)}${tokenPart}${rangePart}${expandHint}`,
				0,
				0,
			),
		);

		if (expanded) {
			const detailLine =
				`mode: ${data.mode} (${data.when})  ·  log size: ${formatBytes(data.bytesBefore)} → ${formatBytes(data.bytesAfter)}` +
				(data.patchIds.length > 0 ? `  ·  patch #${data.patchIds.join(", #")}` : "");
			box.addChild(new Text(theme.fg("dim", detailLine), 0, 0));
		}

		return box;
	});

	pi.registerEntryRenderer<TranscriptRevertEvent>(REVERT_ENTRY_TYPE, (entry, { expanded }, theme) => {
		const data = entry.data;
		const box = new Box(1, 0, (text) => theme.bg("customMessageBg", text));
		const restored = data ? `${data.itemsRestored} items` : "previous state";
		box.addChild(
			new Text(
				`${theme.fg("warning", "↺ ")}${theme.bold("Transcript reverted")} ${theme.fg("muted", `(${restored})`)}`,
				0,
				0,
			),
		);
		if (expanded && data?.reason) {
			box.addChild(new Text(theme.fg("dim", data.reason), 0, 0));
		}
		return box;
	});
}

function summarizeEntryPreview(entry: ActiveEntry): { chars: number; images: number; preview: string } {
	const content = (entry.message as { content?: unknown }).content;
	let images = 0;
	let text = "";

	if (typeof content === "string") {
		text = content;
	} else if (Array.isArray(content)) {
		const parts: string[] = [];
		for (const block of content) {
			if (!block || typeof block !== "object") continue;
			const b = block as Record<string, unknown>;
			if (b.type === "image") {
				images += 1;
				parts.push("[image]");
			} else if (b.type === "toolCall") {
				const cmd = (b.arguments as { command?: unknown } | undefined)?.command;
				parts.push(`$${typeof cmd === "string" ? ` ${cmd}` : ` ${String(b.name ?? "tool")}`}`);
			} else if (b.type === "thinking" && typeof b.thinking === "string") {
				parts.push(`[thinking: ${b.thinking.slice(0, 60)}]`);
			} else if (typeof b.text === "string") {
				parts.push(b.text);
			}
		}
		text = parts.join(" ");
	} else {
		text = JSON.stringify(content ?? "");
	}

	const compact = text.replace(/\s+/g, " ").trim();
	return {
		chars: text.length,
		images,
		preview: compact.length > 100 ? `${compact.slice(0, 97)}...` : compact,
	};
}

/** Open an interactive TUI viewer listing all active entries in transcript.jsonl. */
export async function openTranscriptInspector(
	ctx: ExtensionContext,
	manager: TranscriptManager,
	activeModel?: Model<any>,
): Promise<void> {
	const entries = manager.getActiveEntries(activeModel);
	if (ctx.mode !== "tui") {
		const summary = entries
			.map((e) => {
				const info = summarizeEntryPreview(e);
				return `#${e.id} [${e.message.role}] (${formatInt(info.chars)}c${info.images ? `, ${info.images}img` : ""}) ${info.preview}`;
			})
			.join("\n");
		ctx.ui.notify(summary || "Transcript is empty.", "info");
		return;
	}

	const rows = entries.map((e) => ({ entry: e, ...summarizeEntryPreview(e) }));
	const totalChars = rows.reduce((sum, r) => sum + r.chars, 0);

	await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
		let scroll = 0;
		const pageSize = 14;

		return {
			render(width: number): string[] {
				const lines: string[] = [];
				const title =
					`${theme.fg("accent", theme.bold("✎ Freehand Transcript Inspector"))}  ` +
					theme.fg(
						"muted",
						`${rows.length} active entries · ${manager.getLogRecordCount()} log lines · ${formatInt(totalChars)} chars`,
					);
				lines.push(truncateToWidth(title, width));
				lines.push(truncateToWidth(theme.fg("dim", `File: ${manager.transcriptPath}`), width));
				lines.push("");

				if (rows.length === 0) {
					lines.push(theme.fg("muted", "  (empty transcript)"));
				} else {
					const maxScroll = Math.max(0, rows.length - pageSize);
					scroll = Math.max(0, Math.min(scroll, maxScroll));
					const visible = rows.slice(scroll, scroll + pageSize);
					for (const row of visible) {
						const idStr = theme.fg("accent", `#${String(row.entry.id).padStart(3, " ")}`);
						const roleColor =
							row.entry.message.role === "assistant"
								? "success"
								: row.entry.message.role === "toolResult"
									? "warning"
									: "muted";
						const roleStr = theme.fg(roleColor, row.entry.message.role.padEnd(10, " "));
						const sizeStr = theme.fg(
							"dim",
							`${formatInt(row.chars).padStart(6, " ")}c${row.images ? ` +${row.images}img` : ""}`,
						);
						lines.push(truncateToWidth(` ${idStr}  ${roleStr} ${sizeStr}  ${row.preview}`, width));
					}
					if (rows.length > pageSize) {
						lines.push("");
						lines.push(
							theme.fg(
								"dim",
								`Showing ${scroll + 1}-${Math.min(rows.length, scroll + pageSize)} of ${rows.length} · ↑/↓/PgUp/PgDn scroll · Esc/Enter close`,
							),
						);
					} else {
						lines.push("");
						lines.push(theme.fg("dim", "Press Esc or Enter to close"));
					}
				}
				return lines;
			},

			handleInput(data: string): void {
				if (
					keybindings.matches(data, "tui.select.cancel") ||
					keybindings.matches(data, "tui.select.confirm") ||
					data === "q"
				) {
					done(undefined);
					return;
				}
				if (keybindings.matches(data, "tui.select.up") || data === "k") {
					scroll = Math.max(0, scroll - 1);
					tui.requestRender();
				} else if (keybindings.matches(data, "tui.select.down") || data === "j") {
					scroll = Math.min(Math.max(0, rows.length - pageSize), scroll + 1);
					tui.requestRender();
				} else if (keybindings.matches(data, "tui.select.pageUp")) {
					scroll = Math.max(0, scroll - pageSize);
					tui.requestRender();
				} else if (keybindings.matches(data, "tui.select.pageDown")) {
					scroll = Math.min(Math.max(0, rows.length - pageSize), scroll + pageSize);
					tui.requestRender();
				}
			},

			invalidate() {},
		};
	});
}
