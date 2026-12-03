/**
 * Unit tests for the unified colorful 2-line English Freehand TUI footer bar.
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

describe("Freehand unified colorful English footer bar", () => {
	it("renders a 2-line colorful bar with | separators, 1-decimal k/M counts, and no cache/out/time/mode clutter", () => {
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
			width: 120,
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
		assert.ok(lines[0]!.includes("(main) | refactor"));
		assert.ok(lines[0]!.includes("(provider-a) test-model • max"));

		assert.ok(lines[1]!.includes("4.7k/1.0M (0.5%) | turn 5 | total 4.7k | $0.003 | 2 edits"));
		assert.equal(/cache|uncached|\bout\b|self-ctx|overflow-ctx|auto-compact/i.test(lines[1]!), false);
		assert.equal(/\d+\.\dm\b/.test(lines[1]!), false);
		assert.equal(/[\u4e00-\u9fff]/.test(lines.join("\n")), false);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= 120);
		}
	});

	it("applies distinct theme colors and per-character RGB gradient across the Freehand badge", () => {
		const usedColors = new Set<string>();
		const gradientRgb: Array<{ r: number; g: number; b: number }> = [];
		const trackingTheme = {
			appearance: "dark",
			fg: (color: string, text: string) => {
				usedColors.add(color);
				return text;
			},
			bg: (_color: string, text: string) => text,
			bold: (text: string) => text,
			style: (text: string, opts: { fg?: { kind?: string; r?: number; g?: number; b?: number } }) => {
				if (opts.fg?.kind === "rgb") {
					gradientRgb.push({ r: opts.fg.r!, g: opts.fg.g!, b: opts.fg.b! });
				}
				return text;
			},
		} as any;

		const meta = createInitialMeta(200_000, 1_000);
		meta.turn = 3;
		meta.lastContextTokens = 40_000;
		meta.inputTokens = 120_000;
		meta.costUsd = 0.042;

		renderFreehandFooterLines({
			width: 120,
			cwd: "/tmp/demo",
			gitBranch: "main",
			sessionName: "work",
			model: { id: "test-model", provider: "provider-a", reasoning: true, contextWindow: 200_000 } as any,
			thinkingLevel: "high",
			availableProviderCount: 2,
			extensionStatuses: new Map(),
			fallbackContextTokens: 0,
			state: { enabled: true, showBar: true, autoCompaction: "off", meta },
			theme: trackingTheme,
		});

		assert.equal(gradientRgb.length, 9); // "✎Freehand" non-space chars
		assert.notDeepEqual(gradientRgb[0], gradientRgb[gradientRgb.length - 1]);
		assert.ok(usedColors.has("accent"));
		assert.ok(usedColors.has("syntaxVariable"));
		assert.ok(usedColors.has("syntaxKeyword"));
		assert.ok(usedColors.has("syntaxString"));
		assert.ok(usedColors.has("success"));
		assert.ok(usedColors.has("thinkingHigh"));
		assert.ok(usedColors.has("borderMuted"));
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
