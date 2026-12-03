/**
 * Unit tests for the unified English full-telemetry Freehand TUI footer bar.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createInitialMeta, formatFillPercent, recordTurnUsage } from "../extensions/meter.ts";
import { renderFreehandFooterLines } from "../extensions/ui.ts";

const mockTheme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as any;

describe("Freehand unified English full-telemetry footer bar", () => {
	it("renders full-precision 3-line telemetry without omitting zero cache_write/uncached/cost fields", () => {
		const startedAt = 1_000;
		const meta = createInitialMeta(1_000_000, startedAt);
		recordTurnUsage(
			meta,
			{
				input: 1_400,
				cacheRead: 3_300,
				cacheWrite: 0,
				output: 1_600,
				totalTokens: 6_300,
				cost: { input: 0.001, output: 0.001, cacheRead: 0.001, cacheWrite: 0, total: 0.003 },
			},
			1_000_000,
		);
		meta.turn = 5;
		meta.transcriptEdits = 2;

		const lines = renderFreehandFooterLines({
			width: 140,
			cwd: "/tmp/demo-project",
			gitBranch: "main",
			sessionName: "refactor",
			model: {
				id: "test-model",
				provider: "provider-a",
				api: "openai-completions",
				reasoning: true,
				contextWindow: 1_000_000,
			} as any,
			thinkingLevel: "max",
			availableProviderCount: 2,
			extensionStatuses: new Map([["freehand", "duplicate-should-be-ignored"]]),
			fallbackContextTokens: 0,
			nowMs: startedAt + 72_000,
			state: {
				enabled: true,
				showBar: true,
				autoCompaction: "off",
				meta,
			},
			theme: mockTheme,
		});

		assert.equal(lines.length, 3);
		assert.ok(lines[0]!.includes("✎ Freehand"));
		assert.ok(lines[0]!.includes("(main)"));
		assert.ok(lines[0]!.includes("(provider-a) test-model • max"));

		// Line 2: exact integer ctx/window, turn, full per-turn cache_read/cache_write/uncached, and ctx mode.
		assert.ok(lines[1]!.includes("4,700/1,000,000 (0.5%)"));
		assert.ok(lines[1]!.includes("turn 5"));
		assert.ok(lines[1]!.includes("cache_read 3,300 (70%), cache_write 0, uncached 1,400"));
		assert.ok(lines[1]!.includes("self-ctx"));

		// Line 3: complete cumulative totals (in/cache_read/cache_write/uncached/out), cost, elapsed, edits.
		assert.ok(lines[2]!.includes("total in 4,700 (cache_read 3,300 [70%], cache_write 0, uncached 1,400)"));
		assert.ok(lines[2]!.includes("out 1,600"));
		assert.ok(lines[2]!.includes("$0.003"));
		assert.ok(lines[2]!.includes("1.2m"));
		assert.ok(lines[2]!.includes("2 edits"));

		assert.equal(/[\u4e00-\u9fff]/.test(lines.join("\n")), false);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= 140);
		}
	});

	it("truncates gracefully on narrow terminals without exceeding terminal width", () => {
		const meta = createInitialMeta(200_000, 1_000);
		meta.lastContextTokens = 60_000;
		meta.turn = 12;

		const lines = renderFreehandFooterLines({
			width: 50,
			cwd: "/very/long/path/to/some/project/directory",
			gitBranch: "feature/very-long-branch-name",
			sessionName: undefined,
			model: { id: "reason-model", provider: "provider-b", reasoning: true, contextWindow: 200_000 } as any,
			thinkingLevel: "high",
			availableProviderCount: 3,
			extensionStatuses: new Map([["other-ext", "online"]]),
			fallbackContextTokens: 0,
			nowMs: 61_000,
			state: {
				enabled: true,
				showBar: true,
				autoCompaction: "overflow",
				meta,
			},
			theme: mockTheme,
		});

		assert.equal(lines.length, 4);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= 50, `Line exceeded width 50: "${line}" (${visibleWidth(line)})`);
		}
		assert.equal(lines[3], "online");
	});

	it("formats low and high fill percentages cleanly", () => {
		assert.equal(formatFillPercent(0), "0%");
		assert.equal(formatFillPercent(0.0047), "0.5%");
		assert.equal(formatFillPercent(0.083), "8.3%");
		assert.equal(formatFillPercent(0.246), "25%");
		assert.equal(formatFillPercent(null), null);
	});
});
