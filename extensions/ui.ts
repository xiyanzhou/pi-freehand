/**
 * TUI components for pi-freehand:
 * - Unified 2-line English Freehand footer bar.
 * - Durable collapsible entry cards for transcript edits and reverts.
 * - Native Pi selector inspector for active transcript.jsonl entries.
 */

import { homedir } from "node:os";
import { relative } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Box, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	type AutoCompactionMode,
	buildMeterBar,
	formatCompactTokens,
	formatFillPercent,
	type FreehandMeta,
	type TranscriptEditEvent,
	type TranscriptRevertEvent,
} from "./meter.ts";
import type { ActiveEntry, TranscriptManager } from "./transcript.ts";

export const STATUS_KEY = "freehand";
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

function fillColor(ratio: number | null): "error" | "warning" | "accent" {
	return ratio !== null && ratio >= 0.85 ? "error" : ratio !== null && ratio >= 0.6 ? "warning" : "accent";
}

function shortenHomePath(cwd: string): string {
	const home = homedir();
	if (!home) return cwd;
	if (cwd === home) return "~";
	const rel = relative(home, cwd);
	return rel && !rel.startsWith("..") && !rel.startsWith("/") ? `~/${rel}` : cwd;
}

function composeSplitRow(left: string, right: string, width: number, styleRight: (s: string) => string): string {
	let leftText = left;
	let leftW = visibleWidth(leftText);
	if (leftW > width) {
		leftText = truncateToWidth(leftText, width, "…");
		leftW = visibleWidth(leftText);
	}
	if (!right) return leftText;
	const availRight = width - leftW - 2;
	if (availRight <= 0) return leftText;
	const rightStyled = styleRight(truncateToWidth(right, availRight, ""));
	return `${leftText}${" ".repeat(Math.max(1, width - leftW - visibleWidth(rightStyled)))}${rightStyled}`;
}

/**
 * Pure renderer for the unified 2-line English Freehand TUI footer bar.
 */
export function renderFreehandFooterLines(input: RenderFooterLineInput): string[] {
	const { width, theme, state } = input;
	const m = state.meta;

	// Line 1: badge + cwd/branch/session (left) & model/thinking (right)
	const badge = theme.fg("accent", theme.bold("✎ Freehand"));
	let loc = shortenHomePath(input.cwd);
	if (input.gitBranch) loc += ` (${input.gitBranch})`;
	if (input.sessionName) loc += ` · ${input.sessionName}`;
	const line1Left = `${badge}  ${theme.fg("muted", loc)}`;

	let modelLabel = input.model?.id ?? "no-model";
	if (input.model?.reasoning) modelLabel = `${modelLabel} • ${input.thinkingLevel || "off"}`;
	let line1Right = modelLabel;
	if (input.availableProviderCount > 1 && input.model) {
		const withProvider = `(${input.model.provider}) ${modelLabel}`;
		if (visibleWidth(line1Left) + 2 + visibleWidth(withProvider) <= width) line1Right = withProvider;
	}
	const line1 = composeSplitRow(line1Left, line1Right, width, (s) => theme.fg("dim", s));

	// Line 2: progress bar + turn + I/O + split cache + cost + edits (left) & ctx mode (right)
	const windowTokens = m?.contextWindow ?? input.model?.contextWindow ?? null;
	const isEst = m?.contextEstimate !== null && m?.contextEstimate !== undefined;
	const ctxTokens = isEst ? m!.contextEstimate! : m && m.lastContextTokens > 0 ? m.lastContextTokens : input.fallbackContextTokens;
	const ratio = windowTokens && windowTokens > 0 ? Math.max(0, Math.min(1, ctxTokens / windowTokens)) : null;
	const pctStr = formatFillPercent(ratio);

	const barColor = fillColor(ratio);
	const tokText = `${isEst ? "~" : ""}${formatCompactTokens(ctxTokens)}`;
	const winPart = `${windowTokens ? `/${formatCompactTokens(windowTokens)}` : ""}${pctStr ? ` (${pctStr})` : ""}`;
	let ctxSeg = `${theme.fg(barColor, buildMeterBar(ratio, 14))} ${theme.fg(barColor, tokText)}${theme.fg("dim", winPart)}`;

	if (isEst && m?.lastEditDeltaPercent !== null && m?.lastEditDeltaPercent !== undefined) {
		const sign = m.lastEditDeltaPercent > 0 ? "+" : "";
		ctxSeg += ` ${theme.fg(m.lastEditDeltaPercent < 0 ? "success" : "warning", `${sign}${m.lastEditDeltaPercent}%`)}`;
	}

	const segs = [ctxSeg];
	if (m && m.turn > 0) segs.push(theme.fg("muted", `T${m.turn}`));
	if (m && (m.inputTokens > 0 || m.outputTokens > 0)) {
		segs.push(theme.fg("dim", `↑${formatCompactTokens(m.inputTokens)} ↓${formatCompactTokens(m.outputTokens)}`));
	}
	if (m && (m.lastContextTokens > 0 || m.cacheReadTokens > 0 || m.cacheWriteTokens > 0)) {
		const rTok = m.lastContextTokens > 0 ? m.lastCacheReadTokens : m.cacheReadTokens;
		const wTok = m.lastContextTokens > 0 ? m.lastCacheWriteTokens : m.cacheWriteTokens;
		const denom = m.lastContextTokens > 0 ? m.lastContextTokens : m.inputTokens;
		const hitPct = denom > 0 ? Math.round((rTok / denom) * 100) : 0;
		const hitColor = hitPct >= 60 ? "success" : hitPct >= 25 ? "muted" : "dim";
		segs.push(
			`${theme.fg("dim", "cache ")}${theme.fg(hitColor, `r:${formatCompactTokens(rTok)} (${hitPct}%)`)}${theme.fg("dim", ` w:${formatCompactTokens(wTok)}`)}`,
		);
	}
	if (m && m.costUsd > 0) segs.push(theme.fg("muted", `$${m.costUsd.toFixed(m.costUsd >= 10 ? 2 : 3)}`));
	if (m && m.transcriptEdits > 0) {
		segs.push(theme.fg("accent", `${m.transcriptEdits} edit${m.transcriptEdits === 1 ? "" : "s"}`));
	}

	const compactLabel =
		state.autoCompaction === "off" ? "self-ctx" : state.autoCompaction === "overflow" ? "overflow-ctx" : "auto-compact";
	const line2 = composeSplitRow(segs.join(theme.fg("dim", " · ")), compactLabel, width, (s) => theme.fg("dim", s));
	const lines = [line1, line2];

	// Preserve statuses published by other extensions.
	const otherStatuses = Array.from(input.extensionStatuses.entries())
		.filter(([k]) => k !== STATUS_KEY)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([, text]) => text.replace(/[\r\n\t]+/g, " ").replace(/ +/g, " ").trim())
		.filter(Boolean);
	if (otherStatuses.length > 0) {
		lines.push(truncateToWidth(otherStatuses.join("  "), width, theme.fg("dim", "…")));
	}

	return lines;
}

/** Manages the unified Freehand footer bar lifecycle cleanly without leaking listeners. */
export class FreehandChromeController {
	private footerInstalled = false;
	private triggerRender: (() => void) | undefined;

	public sync(ctx: ExtensionContext, getState: () => FreehandFooterState, forceInstall = false): void {
		if (!ctx.hasUI) return;
		const state = getState();

		if (!state.enabled) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			if (this.footerInstalled) this.uninstallFooter(ctx);
			return;
		}

		if (ctx.mode === "tui" && state.showBar) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			if (!this.footerInstalled || forceInstall) this.installFooter(ctx, getState);
			else this.triggerRender?.();
			return;
		}

		if (this.footerInstalled) this.uninstallFooter(ctx);
		this.updateStatusBadge(ctx, state);
	}

	public requestRender(): void {
		this.triggerRender?.();
	}

	public dispose(): void {
		this.footerInstalled = false;
		this.triggerRender = undefined;
	}

	private installFooter(ctx: ExtensionContext, getState: () => FreehandFooterState): void {
		this.footerInstalled = true;
		ctx.ui.setFooter((tui, theme, footerData) => {
			const unsub = footerData.onBranchChange(() => tui.requestRender());
			const request = () => tui.requestRender();
			this.triggerRender = request;

			return {
				dispose: () => {
					unsub();
					if (this.triggerRender === request) this.triggerRender = undefined;
				},
				invalidate() {},
				render(width: number): string[] {
					const state = getState();
					const fallbackContextTokens =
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
						fallbackContextTokens,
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

	private updateStatusBadge(ctx: ExtensionContext, state: FreehandFooterState): void {
		const m = state.meta;
		if (!m) {
			ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("accent", "✎ freehand"));
			return;
		}
		const ctxTok = m.contextEstimate ?? m.lastContextTokens;
		const ratio = m.contextWindow && m.contextWindow > 0 ? Math.max(0, Math.min(1, ctxTok / m.contextWindow)) : null;
		const pct = formatFillPercent(ratio);
		const parts = ["✎ freehand"];
		if (m.turn > 0) parts.push(`T${m.turn}`);
		if (ctxTok > 0) {
			const s = `${m.contextEstimate !== null ? "~" : ""}${formatCompactTokens(ctxTok)}`;
			parts.push(pct ? `${s} (${pct})` : s);
		}
		if (m.transcriptEdits > 0) parts.push(`${m.transcriptEdits} edit${m.transcriptEdits === 1 ? "" : "s"}`);
		ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg(fillColor(ratio), parts.join(" · ")));
	}
}

/** Register durable TUI entry renderers for transcript edits and reverts. */
export function registerFreehandEntryRenderers(pi: ExtensionAPI): void {
	pi.registerEntryRenderer<TranscriptEditEvent>(EDIT_ENTRY_TYPE, (entry, { expanded }, theme) => {
		const d = entry.data;
		if (!d) return new Text(theme.fg("accent", "✦ Context edited"), 0, 0);

		const box = new Box(1, 0, (text) => theme.bg("customMessageBg", text));
		if (d.addedImages > 0 && d.ranges.length === 0 && d.itemsAfter >= d.itemsBefore) {
			box.addChild(
				new Text(
					`${theme.fg("accent", "✦ ")}${theme.bold("Model viewed image")} ${theme.fg("muted", `(+${d.addedImages})`)}`,
					0,
					0,
				),
			);
			return box;
		}

		let tokPart = "";
		if (d.tokensBefore && d.tokensAfterEst !== null) {
			const pct = Math.round(((d.tokensAfterEst - d.tokensBefore) / d.tokensBefore) * 100);
			const sign = pct > 0 ? "+" : "";
			tokPart =
				` · ~${formatCompactTokens(d.tokensBefore)} → ~${formatCompactTokens(d.tokensAfterEst)} ` +
				theme.fg(pct < 0 ? "success" : pct > 0 ? "warning" : "muted", `(${sign}${pct}%)`);
		}
		const rangePart = d.ranges.length > 0 ? theme.fg("dim", ` [${d.ranges.map(([s, e]) => `${s}..${e}`).join(", ")}]`) : "";
		box.addChild(
			new Text(
				`${theme.fg("accent", "✦ ")}${theme.bold("Context curated")} ${theme.fg("muted", `${d.itemsBefore} → ${d.itemsAfter} items`)}${tokPart}${rangePart}`,
				0,
				0,
			),
		);
		if (expanded) box.addChild(new Text(theme.fg("dim", `mode: ${d.mode}`), 0, 0));
		return box;
	});

	pi.registerEntryRenderer<TranscriptRevertEvent>(REVERT_ENTRY_TYPE, (entry, { expanded }, theme) => {
		const d = entry.data;
		const box = new Box(1, 0, (text) => theme.bg("customMessageBg", text));
		box.addChild(
			new Text(
				`${theme.fg("warning", "↺ ")}${theme.bold("Transcript reverted")} ${theme.fg("muted", `(${d ? `${d.itemsRestored} items` : "previous"})`)}`,
				0,
				0,
			),
		);
		if (expanded && d?.reason) box.addChild(new Text(theme.fg("dim", d.reason), 0, 0));
		return box;
	});
}

function formatEntryLine(entry: ActiveEntry): string {
	const content = (entry.message as { content?: unknown }).content;
	let images = 0;
	let text = "";
	if (typeof content === "string") {
		text = content;
	} else if (Array.isArray(content)) {
		text = content
			.map((b) => {
				if (!b || typeof b !== "object") return "";
				const o = b as Record<string, unknown>;
				if (o.type === "image") {
					images += 1;
					return "[img]";
				}
				if (o.type === "toolCall") {
					const cmd = (o.arguments as { command?: unknown } | undefined)?.command;
					return `$ ${typeof cmd === "string" ? cmd : String(o.name ?? "tool")}`;
				}
				if (o.type === "thinking" && typeof o.thinking === "string") return `[think: ${o.thinking.slice(0, 40)}]`;
				return typeof o.text === "string" ? o.text : "";
			})
			.filter(Boolean)
			.join(" ");
	} else {
		text = JSON.stringify(content ?? "");
	}
	const preview = text.replace(/\s+/g, " ").trim();
	const short = preview.length > 80 ? `${preview.slice(0, 77)}...` : preview;
	return `#${entry.id} [${entry.message.role}] (${formatCompactTokens(text.length)}c${images ? ` +${images}img` : ""}) ${short}`;
}

/** Browse active transcript.jsonl entries using Pi's native scrollable selector. */
export async function openTranscriptInspector(
	ctx: ExtensionContext,
	manager: TranscriptManager,
	activeModel?: Model<any>,
): Promise<void> {
	const entries = manager.getActiveEntries(activeModel);
	const lines = entries.map(formatEntryLine);
	if (lines.length === 0) {
		ctx.ui.notify("Transcript is empty.", "info");
		return;
	}
	if (!ctx.hasUI) {
		ctx.ui.notify(lines.join("\n"), "info");
		return;
	}
	await ctx.ui.select(
		`Transcript (${entries.length} active / ${manager.getLogRecordCount()} lines) — ${manager.transcriptPath}`,
		lines,
	);
}
