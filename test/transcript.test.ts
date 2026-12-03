/**
 * Unit tests for append-only JSONL transcript management, range replacement,
 * sidecar signature preservation, pairing validation, image loading, and revert.
 */

import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import {
	coalesceConsecutiveUserMessages,
	sha256,
	TranscriptManager,
} from "../extensions/transcript.ts";

/** Minimal valid 1x1 PNG buffer for image loading tests. */
const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
	"base64",
);

function makeTempDir(prefix = "pi-freehand-test-"): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function makeUser(text: string, ts = 1_000): UserMessage {
	return { role: "user", content: text, timestamp: ts };
}

function makeAssistantToolCall(callId: string, command: string, ts = 2_000): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "plan step", thinkingSignature: "opaque_sig_abc123" },
			{ type: "text", text: "Running command.", textSignature: "txt_sig_1" },
			{
				type: "toolCall",
				id: callId,
				name: "bash",
				arguments: { command },
				thoughtSignature: "thought_sig_xyz",
			},
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		usage: {
			input: 100,
			output: 50,
			cacheRead: 800,
			cacheWrite: 100,
			totalTokens: 1050,
			cost: { input: 0.001, output: 0.001, cacheRead: 0.0002, cacheWrite: 0.0005, total: 0.0027 },
		},
		stopReason: "toolUse",
		timestamp: ts,
	};
}

function makeToolResult(callId: string, output: string, ts = 3_000): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: callId,
		toolName: "bash",
		content: [{ type: "text", text: output }],
		isError: false,
		timestamp: ts,
	};
}

describe("TranscriptManager (append-only JSONL + range replacement)", () => {
	it("appends JSONL incrementally and strips opaque signatures from disk while restoring them in memory", () => {
		const root = makeTempDir();
		try {
			const mgr = new TranscriptManager({ sessionDir: join(root, "s1"), sessionId: "s1", cwd: root });
			const u1 = makeUser("Fix the bug", 1000);
			const a1 = makeAssistantToolCall("call_1", "npm test", 2000);
			const t1 = makeToolResult("call_1", "1 failing test", 3000);

			mgr.appendMessages([u1, a1, t1]);
			mgr.markAccepted();
			mgr.saveState();

			// Verify transcript.jsonl is compact JSONL without opaque thinking/thought signatures or usage spam.
			const rawDisk = readFileSync(mgr.transcriptPath, "utf8");
			const lines = rawDisk.trim().split("\n");
			assert.equal(lines.length, 3);
			assert.equal(rawDisk.includes("opaque_sig_abc123"), false);
			assert.equal(rawDisk.includes("thought_sig_xyz"), false);
			assert.equal(rawDisk.includes("cacheRead"), false);

			const parsed0 = JSON.parse(lines[0]!) as { id: number; role: string };
			assert.equal(parsed0.id, 0);
			assert.equal(parsed0.role, "user");

			// Verify rehydrated messages restore exact provider signatures for prompt-cache & reasoning continuity.
			const active = mgr.getActiveMessages();
			assert.equal(active.length, 3);
			const restoredAssistant = active[1] as AssistantMessage;
			assert.equal(restoredAssistant.role, "assistant");
			const thinkingBlock = restoredAssistant.content[0];
			assert.equal(thinkingBlock?.type, "thinking");
			if (thinkingBlock?.type === "thinking") {
				assert.equal(thinkingBlock.thinkingSignature, "opaque_sig_abc123");
			}
			const toolBlock = restoredAssistant.content[2];
			assert.equal(toolBlock?.type, "toolCall");
			if (toolBlock?.type === "toolCall") {
				assert.equal(toolBlock.thoughtSignature, "thought_sig_xyz");
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("applies append-only range replacement without rewriting the earlier file prefix", () => {
		const root = makeTempDir();
		try {
			const mgr = new TranscriptManager({ sessionDir: join(root, "s2"), sessionId: "s2", cwd: root });
			mgr.appendMessages([
				makeUser("Initial task", 1000),
				makeAssistantToolCall("call_1", "cat noisy.log", 2000),
				makeToolResult("call_1", "A".repeat(20_000), 3000),
				makeAssistantToolCall("call_2", "npm test", 4000),
				makeToolResult("call_2", "all tests passed", 5000),
			]);
			mgr.meta.lastContextTokens = 10_000;
			mgr.markAccepted();

			const prefixBefore = readFileSync(mgr.transcriptPath);
			const prefixHashBefore = sha256(prefixBefore);

			// Model appends one line replacing noisy entries [1, 2] with a short summary.
			appendFileSync(
				mgr.transcriptPath,
				`${JSON.stringify({ replaces: [1, 2], role: "user", content: "Inspected noisy.log: found timeout bug." })}\n`,
				"utf8",
			);

			const res = mgr.detectAndApplyEdits("mid-turn");
			assert.equal(res.changed, true);
			assert.ok(res.applied);
			assert.equal(res.applied.mode, "append");
			assert.equal(res.applied.itemsBefore, 5);
			assert.equal(res.applied.itemsAfter, 4);
			assert.deepEqual(res.applied.ranges, [[1, 2]]);
			assert.equal(res.applied.patchIds.length, 1);
			assert.ok(res.applied.tokensAfterEst !== null && res.applied.tokensAfterEst < 10_000);

			// Confirm prefix bytes [0..prefixBefore.length) were NEVER rewritten!
			const diskAfter = readFileSync(mgr.transcriptPath);
			assert.equal(sha256(diskAfter.subarray(0, prefixBefore.length)), prefixHashBefore);

			// Confirm active entries reflect the replacement at the exact original position.
			const entries = mgr.getActiveEntries();
			assert.deepEqual(
				entries.map((e) => e.record.role),
				["user", "user", "assistant", "toolResult"],
			);
			assert.equal((entries[1]!.message as UserMessage).content, "Inspected noisy.log: found timeout bug.");

			// Verify chained replacement targeting the newly stamped patch ID!
			const patchId = res.applied.patchIds[0]!;
			appendFileSync(mgr.transcriptPath, `${JSON.stringify({ replaces: [patchId, patchId] })}\n`, "utf8");
			const dropRes = mgr.detectAndApplyEdits("before-call");
			assert.equal(dropRes.changed, true);
			assert.equal(mgr.getActiveEntries().length, 3);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("supports single-entry toolResult shorthand preserving toolCallId and toolName automatically", () => {
		const root = makeTempDir();
		try {
			const mgr = new TranscriptManager({ sessionDir: join(root, "s3"), sessionId: "s3", cwd: root });
			mgr.appendMessages([
				makeUser("Run build", 1000),
				makeAssistantToolCall("call_build", "npm run build", 2000),
				makeToolResult("call_build", "VERBOSE LOG\n".repeat(500), 3000),
			]);
			mgr.markAccepted();

			// Model trims ONLY entry #2 without repeating role/toolCallId/toolName.
			appendFileSync(
				mgr.transcriptPath,
				`${JSON.stringify({ replaces: [2, 2], content: "Build succeeded (0 warnings)." })}\n`,
				"utf8",
			);

			const res = mgr.detectAndApplyEdits("mid-turn");
			assert.equal(res.changed, true);
			const active = mgr.getActiveMessages();
			assert.equal(active.length, 3);
			const tr = active[2] as ToolResultMessage;
			assert.equal(tr.role, "toolResult");
			assert.equal(tr.toolCallId, "call_build");
			assert.equal(tr.toolName, "bash");
			assert.deepEqual(tr.content, [{ type: "text", text: "Build succeeded (0 warnings)." }]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects patches that break toolCall/toolResult pairing and truncates only the invalid appended tail", () => {
		const root = makeTempDir();
		try {
			const mgr = new TranscriptManager({ sessionDir: join(root, "s4"), sessionId: "s4", cwd: root });
			mgr.appendMessages([
				makeUser("Check repo", 1000),
				makeAssistantToolCall("call_99", "git status", 2000),
				makeToolResult("call_99", "clean", 3000),
			]);
			mgr.markAccepted();
			const originalDisk = readFileSync(mgr.transcriptPath, "utf8");

			// Attempt to drop ONLY the toolResult (#2) while leaving its assistant toolCall (#1) dangling.
			appendFileSync(mgr.transcriptPath, `${JSON.stringify({ replaces: [2, 2] })}\n`, "utf8");

			const res = mgr.detectAndApplyEdits("mid-turn");
			assert.equal(res.changed, false);
			assert.ok(res.errorNote && res.errorNote.includes("unpaired toolCall call_99"));
			// Disk file must be cleanly restored to the exact valid prefix.
			assert.equal(readFileSync(mgr.transcriptPath, "utf8"), originalDisk);
			assert.equal(mgr.getActiveMessages().length, 3);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("loads images via local path shorthand and detects viewed-image edits", () => {
		const root = makeTempDir();
		try {
			const imgPath = join(root, "chart.png");
			writeFileSync(imgPath, TINY_PNG);

			const mgr = new TranscriptManager({ sessionDir: join(root, "s5"), sessionId: "s5", cwd: root });
			mgr.appendMessages([makeUser("Inspect chart.png", 1000)]);
			mgr.markAccepted();

			appendFileSync(
				mgr.transcriptPath,
				`${JSON.stringify({ role: "user", content: [{ type: "image", path: "chart.png" }] })}\n`,
				"utf8",
			);

			const res = mgr.detectAndApplyEdits("mid-turn");
			assert.equal(res.changed, true);
			assert.ok(res.applied?.viewedImages && res.applied.viewedImages.length === 1);
			assert.equal(res.applied.viewedImages[0]?.width, 1);
			assert.equal(res.applied.viewedImages[0]?.height, 1);

			// Verify provider-facing messages contain Pi native ImageContent.
			const msgs = mgr.getActiveMessages();
			assert.equal(msgs.length, 1); // Coalesced consecutive user messages!
			const content = (msgs[0] as UserMessage).content;
			assert.ok(Array.isArray(content));
			const imgBlock = content.find((b) => b.type === "image");
			assert.ok(imgBlock && imgBlock.type === "image");
			assert.equal(imgBlock.mimeType, "image/png");
			assert.equal(imgBlock.data, TINY_PNG.toString("base64"));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("reverts cleanly to transcript.last_good.json and survives resume reload", () => {
		const root = makeTempDir();
		try {
			const sessionDir = join(root, "s6");
			const mgr = new TranscriptManager({ sessionDir, sessionId: "s6", cwd: root });
			mgr.appendMessages([makeUser("Step 1", 1000), makeAssistantToolCall("c1", "ls", 2000), makeToolResult("c1", "ok", 3000)]);
			mgr.markAccepted();
			mgr.saveState();

			// Apply a valid edit (drop [1, 2]).
			appendFileSync(mgr.transcriptPath, `${JSON.stringify({ replaces: [1, 2], role: "user", content: "Done ls" })}\n`, "utf8");
			assert.equal(mgr.detectAndApplyEdits("mid-turn").changed, true);
			assert.equal(mgr.meta.editedPending, true);
			assert.equal(mgr.getActiveEntries().length, 2);

			// Simulate API rejection -> revert to last good snapshot.
			const reverted = mgr.revertToLastGood("HTTP 400 validation failure");
			assert.ok(reverted);
			assert.equal(reverted.itemsRestored, 3);
			assert.equal(mgr.meta.editedPending, false);
			assert.equal(mgr.meta.transcriptReverts, 1);
			assert.equal(mgr.getActiveEntries().length, 3);

			// Simulate process restart / session resume.
			const resumed = new TranscriptManager({ sessionDir, sessionId: "s6", cwd: root });
			assert.equal(resumed.loadExistingState(), true);
			assert.equal(resumed.getActiveEntries().length, 3);
			assert.equal(resumed.meta.transcriptReverts, 1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("coalesces consecutive user messages cleanly without touching non-adjacent messages", () => {
		const messages: AgentMessage[] = [
			makeUser("Prompt 1", 1),
			makeAssistantToolCall("c1", "echo hi", 2),
			makeToolResult("c1", "hi", 3),
			makeUser("[harness] turn 1 | ctx 500", 4),
			makeUser("Prompt 2", 5),
		];
		const merged = coalesceConsecutiveUserMessages(messages);
		assert.equal(merged.length, 4);
		assert.equal((merged[3] as UserMessage).content, "[harness] turn 1 | ctx 500\n\nPrompt 2");
	});
});
