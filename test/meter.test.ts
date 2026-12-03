/**
 * Unit tests for cache-aware resource meter formatting and usage accounting.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	buildMeterBar,
	createInitialMeta,
	formatCompactTokens,
	formatStatusLine,
	getContextFillRatio,
	recordTurnUsage,
} from "../extensions/meter.ts";

describe("Freehand cache-aware resource meter", () => {
	it("splits cache_read, cache_write, and uncached tokens in both per-turn ctx and cumulative totals", () => {
		const startedAt = 1_700_000_000_000;
		const meta = createInitialMeta("sess-1", 200_000, startedAt);

		recordTurnUsage(
			meta,
			{
				input: 320,
				cacheRead: 14_200,
				cacheWrite: 3_900,
				output: 640,
				totalTokens: 19_060,
				cost: { input: 0.001, output: 0.01, cacheRead: 0.004, cacheWrite: 0.015, total: 0.03 },
			},
			200_000,
		);

		assert.equal(meta.turn, 1);
		assert.equal(meta.lastContextTokens, 18_420);
		assert.equal(meta.lastCacheReadTokens, 14_200);
		assert.equal(meta.lastCacheWriteTokens, 3_900);
		assert.equal(meta.lastUncachedInputTokens, 320);

		const line = formatStatusLine(meta, startedAt + 72_000);
		assert.equal(
			line,
			"[harness] turn 1 | ctx 18,420/200,000 (cache_read 14,200, cache_write 3,900, uncached 320) | total in 18,420 (read 14,200, write 3,900) out 640 | $0.030 | 1.2m",
		);
	});

	it("omits uncached segment when zero and formats post-edit estimates cleanly", () => {
		const startedAt = 1_700_000_000_000;
		const meta = createInitialMeta("sess-2", 128_000, startedAt);

		recordTurnUsage(
			meta,
			{
				input: 0,
				cacheRead: 50_000,
				cacheWrite: 2_000,
				output: 500,
				totalTokens: 52_500,
				cost: { input: 0, output: 0.005, cacheRead: 0.01, cacheWrite: 0.005, total: 0.02 },
			},
			128_000,
		);

		const exactLine = formatStatusLine(meta, startedAt + 60_000);
		assert.ok(exactLine.includes("(cache_read 50,000, cache_write 2,000)"));
		assert.equal(exactLine.includes("uncached"), false);

		// Simulate context edit estimate before next real model call: "~" marks estimate while keeping cache split visible.
		meta.contextEstimate = 12_500;
		const estLine = formatStatusLine(meta, startedAt + 60_000);
		assert.ok(estLine.includes("ctx ~12,500/128,000 (cache_read 50,000, cache_write 2,000)"));
	});

	it("renders compact token counts, fill ratios, and meter bars accurately", () => {
		const meta = createInitialMeta("sess-3", 100_000, 0);
		meta.lastContextTokens = 25_000;
		assert.equal(getContextFillRatio(meta), 0.25);
		assert.equal(buildMeterBar(0.25, 16), "████░░░░░░░░░░░░");
		assert.equal(buildMeterBar(null, 8), "░░░░░░░░");
		assert.equal(formatCompactTokens(950), "950");
		assert.equal(formatCompactTokens(18_420), "18.4k");
		assert.equal(formatCompactTokens(1_048_576), "1.05M");
	});
});
