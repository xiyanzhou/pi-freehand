/**
 * TUI components for pi-freehand:
 * - Unified colorful 2-line English Freehand footer bar (zero LLM token cost).
 * - Durable collapsible entry cards for transcript edits and reverts.
 * - Native Pi selector inspector for active transcript.jsonl entries.
 */

import { homedir } from "node:os";
import { relative } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { Box, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	type AutoCompactionMode,
	buildMeterBar,
	formatFillPercent,
	formatInt,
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
	nowMs?: number;
	state: FreehandFooterState;
	theme: Theme;
}

function fillColor(ratio: number | null): "error" | "warning" | "accent" {
	return ratio !== null && ratio >= 0.85 ? "error" : ratio !== null && ratio >= 0.6 ? "warning" : "accent";
}

function thinkingColor(level: string): ThemeColor {
	switch (level) {
		case "minimal":
			return "thinkingMinimal";
		case "low":
			return "thinkingLow";
		case "medium":
			return "thinkingMedium";
		case "high":
			return "thinkingHigh";
		case "xhigh":
			return "thinkingXhigh";
		case "max":
			return "thinkingMax";
		default:
			return "thinkingOff";
	}
}

function shortenHomePath(cwd: string): string {
	const home = homedir();
	if (!home) return cwd;
	if (cwd === home) return "~";
	const rel = relative(home, cwd);
	return rel && !rel.startsWith("..") && !rel.startsWith("/") ? `~/${rel}` : cwd;
}

function composeSplitRow(left: string, right: string, width: number): string {
	let leftText = left;
	let leftW = visibleWidth(leftText);
	if (leftW > width) {
		leftText = truncateToWidth(leftText, width, "…");
		leftW = visibleWidth(leftText);
	}
	if (!right) return leftText;
	const availRight = width - leftW - 2;
	if (availRight <= 0) return leftText;
	const rightText = truncateToWidth(right, availRight, "");
	return `${leftText}${" ".repeat(Math.max(1, width - leftW - visibleWidth(rightText)))}${rightText}`;
}

function renderColoredBar(ratio: number | null, barColor: ThemeColor, theme: Theme): string {
	const raw = buildMeterBar(ratio, 14);
	const emptyIdx = raw.indexOf("░");
	if (emptyIdx === -1) return theme.fg(barColor, raw);
	if (emptyIdx === 0) return theme.fg("borderMuted", raw);
	return `${theme.fg(barColor, raw.slice(0, emptyIdx))}${theme.fg("borderMuted", raw.slice(emptyIdx))}`;
}

function formatMetricSegments(
	meta: FreehandMeta | null,
	ctxTokens: number,
	windowTokens: number | null,
	isEst: boolean,
	nowMs: number,
	theme: Theme,
): { barColor: "error" | "warning" | "accent"; joined: string } {
	const ratio = windowTokens && windowTokens > 0 ? Math.max(0, Math.min(1, ctxTokens / windowTokens)) : null;
	const pctStr = formatFillPercent(ratio);
	const barColor = fillColor(ratio);
	const sep = theme.fg("borderMuted", " | ");

	const tokText = `${isEst ? "~" : ""}${formatInt(ctxTokens)}`;
	const winPart = windowTokens ? theme.fg("muted", `/${formatInt(windowTokens)}`) : "";
	const pctPart = pctStr ? ` ${theme.fg(ratio !== null && ratio >= 0.6 ? barColor : "syntaxVariable", `(${pctStr})`)}` : "";
	let ctxSeg = `${renderColoredBar(ratio, barColor, theme)} ${theme.fg(barColor, theme.bold(tokText))}${winPart}${pctPart}`;

	if (isEst && meta?.lastEditDeltaPercent !== null && meta?.lastEditDeltaPercent !== undefined) {
		const sign = meta.lastEditDeltaPercent > 0 ? "+" : "";
		ctxSeg += ` ${theme.fg(meta.lastEditDeltaPercent < 0 ? "success" : "warning", theme.bold(`${sign}${meta.lastEditDeltaPercent}%`))}`;
	}

	const turn = meta?.turn ?? 0;
	const totIn = meta?.inputTokens ?? 0;
	const costUsd = meta?.costUsd ?? 0;
	const mins = meta ? Math.max(0, (nowMs - meta.startedAt) / 60_000) : 0;

	const segs = [
		ctxSeg,
		`${theme.fg("dim", "turn ")}${theme.fg("syntaxKeyword", theme.bold(String(turn)))}`,
		`${theme.fg("dim", "total ")}${theme.fg("syntaxVariable", formatInt(totIn))}`,
		theme.fg(costUsd >= 1 ? "warning" : "success", theme.bold(`$${costUsd.toFixed(costUsd >= 10 ? 2 : 3)}`)),
		theme.fg("syntaxString", `${mins.toFixed(1)}m`),
	];

	if (meta && meta.transcriptEdits > 0) {
		segs.push(theme.fg("accent", theme.bold(`${meta.transcriptEdits} edit${meta.transcriptEdits === 1 ? "" : "s"}`)));
	}
	if (meta && meta.transcriptReverts > 0) {
		segs.push(theme.fg("warning", theme.bold(`${meta.transcriptReverts} revert${meta.transcriptReverts === 1 ? "" : "s"}`)));
	}

	return { barColor, joined: segs.join(sep) };
}

/**
 * Pure renderer for the unified colorful 2-line English Freehand TUI footer bar.
 * Uses `|` separators, full-precision integers, and rich Pi theme colors (omitting cache & out).
 */
export function renderFreehandFooterLines(input: RenderFooterLineInput): string[] {
	const { width, theme, state } = input;
	const m = state.meta;
	const nowMs = input.nowMs ?? Date.now();
	const sep = theme.fg("borderMuted", " | ");

	// Line 1: Freehand badge + path/branch/session (left) & provider/model/thinking (right)
	const badge = theme.fg("accent", theme.bold("✎ Freehand"));
	let loc = theme.fg("syntaxVariable", shortenHomePath(input.cwd));
	if (input.gitBranch) loc += ` ${theme.fg("success", `(${input.gitBranch})`)}`;
	if (input.sessionName) loc += `${sep}${theme.fg("syntaxString", input.sessionName)}`;
	const line1Left = `${badge}  ${loc}`;

	const modelText = input.model ? theme.fg("text", theme.bold(input.model.id)) : theme.fg("dim", "no-model");
	let modelLabel = modelText;
	if (input.model?.reasoning) {
		const tl = input.thinkingLevel || "off";
		modelLabel = `${modelText} ${theme.fg("borderMuted", "•")} ${theme.fg(thinkingColor(tl), theme.bold(tl))}`;
	}
	let line1Right = modelLabel;
	if (input.availableProviderCount > 1 && input.model) {
		const withProvider = `${theme.fg("syntaxKeyword", `(${input.model.provider})`)} ${modelLabel}`;
		if (visibleWidth(line1Left) + 2 + visibleWidth(withProvider) <= width) line1Right = withProvider;
	}
	const line1 = composeSplitRow(line1Left, line1Right, width);

	// Line 2: colorful two-tone meter + ctx/window (%) | turn | total | cost | elapsed | edits   mode
	const windowTokens = m?.contextWindow ?? input.model?.contextWindow ?? null;
	const isEst = m?.contextEstimate !== null && m?.contextEstimate !== undefined;
	const ctxTokens = isEst ? m!.contextEstimate! : m && m.lastContextTokens > 0 ? m.lastContextTokens : input.fallbackContextTokens;
	const { joined } = formatMetricSegments(m, ctxTokens, windowTokens, isEst, nowMs, theme);

	const modeBadge =
		state.autoCompaction === "off"
			? theme.fg("success", theme.bold("self-ctx"))
			: state.autoCompaction === "overflow"
				? theme.fg("warning", theme.bold("overflow-ctx"))
				: theme.fg("muted", "auto-compact");

	const line2 = composeSplitRow(joined, modeBadge, width);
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
		const theme = ctx.ui.theme;
		const m = state.meta;
		if (!m) {
			ctx.ui.setStatus(STATUS_KEY, theme.fg("accent", theme.bold("✎ Freehand")));
			return;
		}
		const isEst = m.contextEstimate !== null;
		const ctxTok = isEst ? m.contextEstimate! : m.lastContextTokens;
		const { joined } = formatMetricSegments(m, ctxTok, m.contextWindow, isEst, Date.now(), theme);
		ctx.ui.setStatus(STATUS_KEY, `${theme.fg("accent", theme.bold("✎ Freehand"))} ${theme.fg("borderMuted", "|")} ${joined}`);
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
				` | ~${formatInt(d.tokensBefore)} → ~${formatInt(d.tokensAfterEst)} ` +
				theme.fg(pct < 0 ? "success" : pct > 0 ? "warning" : "muted", theme.bold(`(${sign}${pct}%)`));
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
	return `#${entry.id} [${entry.message.role}] (${formatInt(text.length)}c${images ? ` +${images}img` : ""}) ${short}`;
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
