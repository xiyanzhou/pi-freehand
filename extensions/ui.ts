/**
 * TUI components, status bar, context meter widget, durable entry cards, and
 * interactive transcript inspector for pi-freehand.
 */

import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { buildMeterBar, formatCompactTokens, formatInt, getContextFillRatio } from "./meter.ts";
import type { ActiveEntry, TranscriptManager } from "./transcript.ts";
import type { FreehandMeta, TranscriptEditEvent, TranscriptRevertEvent } from "./types.ts";

export const STATUS_KEY = "freehand";
export const WIDGET_KEY = "freehand-meter";
export const EDIT_ENTRY_TYPE = "freehand-edit";
export const REVERT_ENTRY_TYPE = "freehand-revert";

function formatBytes(bytes: number): string {
	if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(2)} MB`;
	if (bytes >= 1_024) return `${(bytes / 1_024).toFixed(1)} KB`;
	return `${bytes} B`;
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

/** Update Pi's footer status badge and optional Freehand context meter widget. */
export function updateFreehandChrome(
	ctx: ExtensionContext,
	options: {
		enabled: boolean;
		showWidget: boolean;
		meta: FreehandMeta | null;
	},
): void {
	if (!ctx.hasUI) return;

	if (!options.enabled || !options.meta) {
		ctx.ui.setStatus(STATUS_KEY, undefined);
		ctx.ui.setWidget(WIDGET_KEY, undefined);
		return;
	}

	const m = options.meta;
	const ctxTokens = m.contextEstimate ?? m.lastContextTokens;
	const ratio = getContextFillRatio(m);
	const pct = ratio !== null ? `${Math.round(ratio * 100)}%` : null;

	// Compact footer status badge.
	const statusParts = ["✎ freehand"];
	if (m.turn > 0) statusParts.push(`T${m.turn}`);
	if (ctxTokens > 0) {
		const tokStr = `${m.contextEstimate !== null ? "~" : ""}${formatCompactTokens(ctxTokens)}`;
		statusParts.push(pct ? `${tokStr} (${pct})` : tokStr);
	}
	if (m.transcriptEdits > 0) {
		statusParts.push(`${m.transcriptEdits} edit${m.transcriptEdits === 1 ? "" : "s"}`);
	}
	const badgeColor = ratio !== null && ratio >= 0.85 ? "error" : ratio !== null && ratio >= 0.6 ? "warning" : "accent";
	ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg(badgeColor, statusParts.join(" · ")));

	if (!options.showWidget || ctx.mode !== "tui") {
		ctx.ui.setWidget(WIDGET_KEY, undefined);
		return;
	}

	// Compact 1-line Freehand context meter bar above the editor.
	ctx.ui.setWidget(WIDGET_KEY, (_tui, theme) => ({
		render(width: number): string[] {
			const barColor =
				ratio !== null && ratio >= 0.85 ? "error" : ratio !== null && ratio >= 0.6 ? "warning" : "accent";
			const bar = theme.fg(barColor, buildMeterBar(ratio, 14));
			const ctxLabel = m.contextWindow
				? `${m.contextEstimate !== null ? "~" : ""}${formatCompactTokens(ctxTokens)}/${formatCompactTokens(m.contextWindow)}${pct ? ` (${pct})` : ""}`
				: `${m.contextEstimate !== null ? "~" : ""}${formatCompactTokens(ctxTokens)}`;

			let cacheSegment = "";
			if (m.lastContextTokens > 0 && m.contextEstimate === null) {
				const hitPct = Math.round((m.lastCacheReadTokens / m.lastContextTokens) * 100);
				cacheSegment = theme.fg(
					"dim",
					`  ·  cache r:${formatCompactTokens(m.lastCacheReadTokens)} (${hitPct}%) w:${formatCompactTokens(m.lastCacheWriteTokens)}`,
				);
			}

			let deltaSegment = "";
			if (m.lastEditDeltaPercent !== null && m.contextEstimate !== null) {
				const sign = m.lastEditDeltaPercent > 0 ? "+" : "";
				const col = m.lastEditDeltaPercent < 0 ? "success" : "warning";
				deltaSegment = theme.fg(col, ` ${sign}${m.lastEditDeltaPercent}%`);
			}

			const costSegment = m.costKnown && m.costUsd > 0 ? theme.fg("muted", `  ·  $${m.costUsd.toFixed(m.costUsd >= 10 ? 2 : 3)}`) : "";
			const editsSegment =
				m.transcriptEdits > 0
					? theme.fg("dim", `  ·  ${m.transcriptEdits} edit${m.transcriptEdits === 1 ? "" : "s"}`)
					: "";

			const line =
				`${theme.fg("accent", "✎ Freehand")}  ${bar} ${theme.fg("muted", ctxLabel)}${deltaSegment}${cacheSegment}${costSegment}${editsSegment}`;
			return [truncateToWidth(line, width)];
		},
		invalidate() {},
	}));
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
				if (keybindings.matches(data, "tui.select.cancel") || keybindings.matches(data, "tui.select.confirm") || data === "q") {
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
