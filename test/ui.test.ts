/**
 * Unit tests for the unified English Freehand TUI footer bar.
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

describe("Freehand unified English footer bar", () => {
	it("renders a clean 2-line English bar with sub-cell fill meter, split cache r/w, cost, and self-ctx badge", () => {
		const meta = createInitialMeta("s-ui", 1_000_000, 1_000);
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
			width: 120,
			cwd: "/tmp/demo-project",
			gitBranch: "main",
			sessionName: "refactor",
			model: {
				id: "deepseek-flash",
				provider: "deepseek",
				api: "openai-completions",
				reasoning: true,
				contextWindow: 1_000_000,
			} as any,
			thinkingLevel: "max",
			availableProviderCount: 2,
			extensionStatuses: new Map([["freehand", "duplicate-should-be-ignored"]]),
			fallbackContextTokens: 0,
			state: {
				enabled: true,
				showBar: true,
				autoCompaction: "off",
				meta,
			},
			theme: mockTheme,
		});

		assert.equal(lines.length, 2);
		assert.ok(lines[0]!.includes("✎ Freehand"));
		assert.ok(lines[0]!.includes("(main)"));
		assert.ok(lines[0]!.includes("(deepseek) deepseek-flash • max"));

		assert.ok(lines[1]!.includes("4.7k/1.00M (0.5%)"));
		assert.ok(lines[1]!.includes("T5"));
		assert.ok(lines[1]!.includes("↑4.7k ↓1.6k"));
		assert.ok(lines[1]!.includes("cache r:3.3k (70%) w:0"));
		assert.ok(lines[1]!.includes("$0.003"));
		assert.ok(lines[1]!.includes("2 edits"));
		assert.ok(lines[1]!.includes("self-ctx"));
		// Must never contain Chinese labels or duplicate freehand status line.
		assert.equal(/[\u4e00-\u9fff]/.test(lines.join("\n")), false);
		assert.ok(visibleWidth(lines[0]!) <= 120);
		assert.ok(visibleWidth(lines[1]!) <= 120);
	});

	it("truncates gracefully on narrow terminals without exceeding terminal width", () => {
		const meta = createInitialMeta("s-narrow", 200_000, 1_000);
		meta.lastContextTokens = 60_000;
		meta.turn = 12;

		const lines = renderFreehandFooterLines({
			width: 50,
			cwd: "/very/long/path/to/some/project/directory",
			gitBranch: "feature/very-long-branch-name",
			sessionName: undefined,
			model: { id: "claude-opus-5-5", provider: "anthropic", reasoning: true, contextWindow: 200_000 } as any,
			thinkingLevel: "high",
			availableProviderCount: 3,
			extensionStatuses: new Map([["other-ext", "online"]]),
			fallbackContextTokens: 0,
			state: {
				enabled: true,
				showBar: true,
				autoCompaction: "overflow",
				meta,
			},
			theme: mockTheme,
		});

		assert.equal(lines.length, 3);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= 50, `Line exceeded width 50: "${line}" (${visibleWidth(line)})`);
		}
		assert.equal(lines[2], "online");
	});

	it("formats low and high fill percentages cleanly", () => {
		assert.equal(formatFillPercent(0), "0%");
		assert.equal(formatFillPercent(0.0047), "0.5%");
		assert.equal(formatFillPercent(0.083), "8.3%");
		assert.equal(formatFillPercent(0.246), "25%");
		assert.equal(formatFillPercent(null), null);
	});
});
