/**
 * Unit tests for settings loading, trust-boundary isolation, and minimalist general-purpose prompt.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	buildFreehandPrompt,
	DEFAULT_SETTINGS,
	loadFreehandSettings,
	mergeSettings,
} from "../extensions/index.ts";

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

	it("rejects mistyped patches and accepts legacy showWidget alias for showBar", () => {
		const merged = mergeSettings(
			{ ...DEFAULT_SETTINGS, extraTools: [] },
			{
				bashTimeoutSeconds: -5,
				autoCompaction: "bogus",
				showWidget: false,
			},
		);
		assert.equal(merged.bashTimeoutSeconds, DEFAULT_SETTINGS.bashTimeoutSeconds);
		assert.equal(merged.autoCompaction, DEFAULT_SETTINGS.autoCompaction);
		assert.equal(merged.showBar, false);
	});
});

describe("buildFreehandPrompt", () => {
	it("produces an ultra-compact general-purpose deterministic prompt without coding restriction", () => {
		const prompt = buildFreehandPrompt({
			transcriptPath: "/tmp/session/transcript.jsonl",
			tools: ["bash"],
			interactive: false,
		});

		const words = prompt.trim().split(/\s+/).length;
		assert.ok(words >= 90 && words <= 155, `Expected ~125 words, got ${words}`);
		assert.equal(/coding agent/i.test(prompt), false, "Prompt must not restrict to coding agent");
		assert.equal(prompt.includes("—"), false, "Prompt must not contain em-dash");
		assert.ok(prompt.includes("Tool: bash."));
		assert.ok(prompt.includes("/tmp/session/transcript.jsonl"));
		assert.ok(prompt.includes('"replaces":[start,end]'));
		assert.ok(prompt.includes("r=read w=write u=uncached"));

		const second = buildFreehandPrompt({
			transcriptPath: "/tmp/session/transcript.jsonl",
			tools: ["bash"],
			interactive: false,
		});
		assert.equal(prompt, second);
	});

	it("swaps ending cleanly for interactive mode and omits meter note when statusLine is false", () => {
		const headless = buildFreehandPrompt({
			transcriptPath: "/tmp/t.jsonl",
			tools: ["bash"],
			interactive: false,
			statusLine: true,
		});
		const interactive = buildFreehandPrompt({
			transcriptPath: "/tmp/t.jsonl",
			tools: ["bash"],
			interactive: true,
			statusLine: false,
		});
		assert.equal(headless.includes("ends the task"), true);
		assert.equal(headless.includes("shown to the user"), false);
		assert.equal(headless.includes("[m] meter"), true);

		assert.equal(interactive.includes("shown to the user"), true);
		assert.equal(interactive.includes("ends the task"), false);
		assert.equal(interactive.includes("[m] meter"), false);
	});
});
