/**
 * Per-turn cache-aware resource meter and usage accounting.
 *
 * Exposes cache_read and cache_write token counts separately in every meter line so
 * frontier models can see prompt-cache efficiency directly and avoid invalidating warm
 * cached prefixes when curating context.
 */

import type { Usage } from "@earendil-works/pi-ai";
import type { FreehandMeta } from "./types.ts";

export const FREEHAND_VERSION = "0.1.0";

/** Create an empty Freehand metadata record for a fresh session. */
export function createInitialMeta(sessionId: string, contextWindow: number | null = null, nowMs = Date.now()): FreehandMeta {
	return {
		version: FREEHAND_VERSION,
		sessionId,
		startedAt: nowMs,
		turn: 0,
		modelCalls: 0,
		bashCalls: 0,
		transcriptEdits: 0,
		transcriptReverts: 0,
		inputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		outputTokens: 0,
		costUsd: 0,
		costKnown: true,
		lastContextTokens: 0,
		lastCacheReadTokens: 0,
		lastCacheWriteTokens: 0,
		lastUncachedInputTokens: 0,
		contextEstimate: null,
		contextWindow,
		lastEditDeltaPercent: null,
		sourceWatermark: 0,
		nextEntryId: 0,
		editedPending: false,
	};
}

/** Account a completed assistant turn's usage into session metadata. */
export function recordTurnUsage(
	meta: FreehandMeta,
	usage: Usage | undefined,
	contextWindow: number | null,
): void {
	meta.turn += 1;
	meta.modelCalls += 1;
	if (contextWindow && contextWindow > 0) {
		meta.contextWindow = contextWindow;
	}
	if (!usage) return;

	const uncached = Math.max(0, Math.round(usage.input || 0));
	const cacheRead = Math.max(0, Math.round(usage.cacheRead || 0));
	const cacheWrite = Math.max(0, Math.round(usage.cacheWrite || 0));
	const output = Math.max(0, Math.round(usage.output || 0));
	const promptTokens = uncached + cacheRead + cacheWrite;

	meta.inputTokens += promptTokens;
	meta.cacheReadTokens += cacheRead;
	meta.cacheWriteTokens += cacheWrite;
	meta.outputTokens += output;
	meta.lastContextTokens = promptTokens;
	meta.lastCacheReadTokens = cacheRead;
	meta.lastCacheWriteTokens = cacheWrite;
	meta.lastUncachedInputTokens = uncached;
	meta.contextEstimate = null;

	const totalCost = usage.cost?.total;
	if (typeof totalCost === "number" && Number.isFinite(totalCost)) {
		meta.costUsd = Math.round((meta.costUsd + totalCost) * 1_000_000) / 1_000_000;
	}
}

/** Format an integer with comma grouping using a deterministic en-US style. */
export function formatInt(value: number): string {
	return Math.round(value).toLocaleString("en-US");
}

/** Format a compact token count for TUI badges and widgets (e.g. 18.4k, 1.0M). */
export function formatCompactTokens(tokens: number): string {
	if (tokens >= 1_000_000) {
		return `${(tokens / 1_000_000).toFixed(tokens >= 10_000_000 ? 1 : 2)}M`;
	}
	if (tokens >= 1_000) {
		return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1)}k`;
	}
	return String(Math.round(tokens));
}

/**
 * Format the compact one-line resource meter appended after every turn.
 *
 * Explicitly splits cache_read and cache_write (plus uncached input when non-zero) for both
 * the current turn's context and cumulative session totals, giving the model direct
 * visibility into prompt-cache economics.
 */
export function formatStatusLine(meta: FreehandMeta, nowMs = Date.now()): string {
	const elapsedMin = Math.max(0, (nowMs - meta.startedAt) / 60_000);
	const isEstimate = meta.contextEstimate !== null;
	const ctxTokens = isEstimate ? meta.contextEstimate! : meta.lastContextTokens;
	const ctxPrefix = isEstimate ? "~" : "";
	const windowPart = meta.contextWindow ? `/${formatInt(meta.contextWindow)}` : "";

	// Per-turn prompt cache breakdown: always expose cache_read and cache_write whenever a
	// real request has been recorded, even right after a mid-turn edit (where "~" marks the estimate).
	let cachePart = "";
	if (meta.lastContextTokens > 0) {
		const parts = [
			`cache_read ${formatInt(meta.lastCacheReadTokens)}`,
			`cache_write ${formatInt(meta.lastCacheWriteTokens)}`,
		];
		if (meta.lastUncachedInputTokens > 0) {
			parts.push(`uncached ${formatInt(meta.lastUncachedInputTokens)}`);
		}
		cachePart = ` (${parts.join(", ")})`;
	}

	const totalCachePart = ` (read ${formatInt(meta.cacheReadTokens)}, write ${formatInt(meta.cacheWriteTokens)})`;
	const costPart = meta.costKnown ? ` | $${meta.costUsd.toFixed(meta.costUsd >= 10 ? 2 : 3)}` : "";

	return (
		`[harness] turn ${meta.turn}` +
		` | ctx ${ctxPrefix}${formatInt(ctxTokens)}${windowPart}${cachePart}` +
		` | total in ${formatInt(meta.inputTokens)}${totalCachePart} out ${formatInt(meta.outputTokens)}` +
		`${costPart}` +
		` | ${elapsedMin.toFixed(1)}m`
	);
}

/** Compute the effective context fill ratio in [0, 1], or null if contextWindow is unknown. */
export function getContextFillRatio(meta: FreehandMeta): number | null {
	if (!meta.contextWindow || meta.contextWindow <= 0) return null;
	const current = meta.contextEstimate ?? meta.lastContextTokens;
	return Math.max(0, Math.min(1, current / meta.contextWindow));
}

const PARTIAL_BLOCKS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉", "█"] as const;

/** Format a fill ratio in [0, 1] as a concise percentage string (e.g. "0.5%", "4.2%", "24%"). */
export function formatFillPercent(ratio: number | null): string | null {
	if (ratio === null) return null;
	const pct = Math.max(0, Math.min(100, ratio * 100));
	if (pct === 0) return "0%";
	if (pct < 10) return `${pct.toFixed(1)}%`;
	return `${Math.round(pct)}%`;
}

/**
 * Build a smooth Unicode progress bar using 1/8th-cell sub-blocks so even low fill ratios
 * (e.g. 0.5% of a 1M context window) render with a subtle visible indicator.
 */
export function buildMeterBar(ratio: number | null, width = 14): string {
	const safeWidth = Math.max(4, width);
	if (ratio === null || ratio <= 0) return "░".repeat(safeWidth);
	const clamped = Math.min(1, ratio);
	const totalEighths = Math.max(1, Math.round(clamped * safeWidth * 8));
	const fullCells = Math.min(safeWidth, Math.floor(totalEighths / 8));
	const remainder = fullCells < safeWidth ? totalEighths % 8 : 0;
	const partial = remainder > 0 ? PARTIAL_BLOCKS[remainder]! : "";
	const empty = Math.max(0, safeWidth - fullCells - (partial ? 1 : 0));
	return "█".repeat(fullCells) + partial + "░".repeat(empty);
}
