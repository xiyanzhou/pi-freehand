/**
 * Unit tests for settings loading, trust-boundary isolation, and minimalist prompt generation.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_SETTINGS, loadFreehandSettings, mergeSettings } from "../extensions/config.ts";
import { buildFreehandPrompt } from "../extensions/prompt.ts";

describe("Freehand config resolution & trust boundary", () => {
	it("merges global settings and ignores project settings when project is untrusted", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-freehand-cfg-"));
		try {
			const agentDir = join(root, "agent");
			const projectDir = join(root, "project");
			mkdirSync(agentDir, { recursive: true });
			mkdirSync(join(projectDir, ".pi"), { recursive: true });

			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					"pi-freehand": {
						enabledByDefault: false,
						bashTimeoutSeconds: 90,
						autoCompaction: "overflow",
					},
				}),
			);
			writeFileSync(
				join(projectDir, ".pi", "settings.json"),
				JSON.stringify({
					"pi-freehand": {
						enabledByDefault: true,
						bashTimeoutSeconds: 300,
						extraTools: ["web_search"],
					},
				}),
			);

			const untrusted = loadFreehandSettings({
				cwd: projectDir,
				isProjectTrusted: false,
				agentDir,
				configDirName: ".pi",
			});
			assert.equal(untrusted.enabledByDefault, false);
			assert.equal(untrusted.bashTimeoutSeconds, 90);
			assert.equal(untrusted.autoCompaction, "overflow");
			assert.deepEqual(untrusted.extraTools, []);

			const trusted = loadFreehandSettings({
				cwd: projectDir,
				isProjectTrusted: true,
				agentDir,
				configDirName: ".pi",
			});
			assert.equal(trusted.enabledByDefault, true);
			assert.equal(trusted.bashTimeoutSeconds, 300);
			assert.equal(trusted.autoCompaction, "overflow");
			assert.deepEqual(trusted.extraTools, ["web_search"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects out-of-range or mistyped setting patches gracefully", () => {
		const merged = mergeSettings(
			{ ...DEFAULT_SETTINGS, extraTools: [] },
			{
				bashTimeoutSeconds: -5,
				imageMaxBytes: 10,
				autoCompaction: "bogus",
				showWidget: "yes",
			},
		);
		assert.equal(merged.bashTimeoutSeconds, DEFAULT_SETTINGS.bashTimeoutSeconds);
		assert.equal(merged.imageMaxBytes, DEFAULT_SETTINGS.imageMaxBytes);
		assert.equal(merged.autoCompaction, DEFAULT_SETTINGS.autoCompaction);
		assert.equal(merged.showWidget, DEFAULT_SETTINGS.showWidget);
	});
});

describe("buildFreehandPrompt", () => {
	it("produces a compact (~200-word) deterministic runtime prompt documenting JSONL replaces and cache meter", () => {
		const prompt = buildFreehandPrompt({
			transcriptPath: "/tmp/session/transcript.jsonl",
			tools: ["bash"],
			interactive: false,
		});

		const words = prompt.trim().split(/\s+/).length;
		assert.ok(words >= 150 && words <= 240, `Expected ~200 words, got ${words}`);
		assert.ok(prompt.includes("Tool: bash."));
		assert.ok(prompt.includes("/tmp/session/transcript.jsonl"));
		assert.ok(prompt.includes('"replaces":[start_id,end_id]'));
		assert.ok(prompt.includes("cache_read"));
		assert.ok(prompt.includes("cache_write"));

		// Prompt must be strictly deterministic for prompt-cache stability.
		const second = buildFreehandPrompt({
			transcriptPath: "/tmp/session/transcript.jsonl",
			tools: ["bash"],
			interactive: false,
		});
		assert.equal(prompt, second);
	});

	it("appends the interactive turn note only in interactive mode", () => {
		const headless = buildFreehandPrompt({
			transcriptPath: "/tmp/t.jsonl",
			tools: ["bash"],
			interactive: false,
		});
		const interactive = buildFreehandPrompt({
			transcriptPath: "/tmp/t.jsonl",
			tools: ["bash"],
			interactive: true,
		});
		assert.equal(headless.includes("interactive session with a person"), false);
		assert.equal(interactive.includes("interactive session with a person"), true);
	});
});
