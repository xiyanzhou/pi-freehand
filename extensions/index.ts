/**
 * pi-freehand — Microsoft Research's Freehand harness mode replicated inside Pi.
 *
 * Core primitives (reusing Pi's native built-in `bash` tool directly with zero tool reimplementation):
 * 1. Minimalist ~200-word runtime prompt (zero behavioral rules or workflow templates).
 * 2. Single active tool (`bash`, using Pi's built-in bash tool and its native timeout/truncation/UI).
 * 3. Self-editable append-only JSONL transcript (`transcript.jsonl`) with range replacement
 *    (`{"replaces":[start,end],...}`), pre-flight tool pairing checks, and automatic revert.
 * 4. Per-turn cache-aware resource meter explicitly splitting `cache_read` and `cache_write`.
 * 5. Automatic threshold compaction disabled by default (model manages its own memory).
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	isToolCallEventType,
} from "@earendil-works/pi-coding-agent";
import { type AutocompleteItem, Key } from "@earendil-works/pi-tui";
import { DEFAULT_SETTINGS, loadFreehandSettingsFromContext } from "./config.ts";
import { formatCompactTokens, formatInt, formatStatusLine, recordTurnUsage } from "./meter.ts";
import { buildFreehandPrompt } from "./prompt.ts";
import { TranscriptManager } from "./transcript.ts";
import type { AutoCompactionMode, FreehandSessionState, FreehandSettings } from "./types.ts";
import {
	EDIT_ENTRY_TYPE,
	FreehandChromeController,
	type FreehandFooterState,
	openTranscriptInspector,
	registerFreehandEntryRenderers,
	REVERT_ENTRY_TYPE,
} from "./ui.ts";

const STATE_ENTRY_TYPE = "freehand-state";
const FALLBACK_STANDARD_TOOLS = ["read", "bash", "edit", "write"];

const SUBCOMMANDS: Array<{ value: string; description: string }> = [
	{ value: "on", description: "Enable Freehand mode" },
	{ value: "off", description: "Disable Freehand mode and restore standard Pi" },
	{ value: "toggle", description: "Toggle Freehand mode" },
	{ value: "status", description: "Show Freehand telemetry, cache stats, and paths" },
	{ value: "meter", description: "Show the exact one-line resource meter sent to the model" },
	{ value: "inspect", description: "Browse active entries in transcript.jsonl" },
	{ value: "edit", description: "Open transcript.jsonl in the editor" },
	{ value: "path", description: "Print transcript.jsonl and session directory paths" },
	{ value: "revert", description: "Revert transcript.jsonl to the last accepted snapshot" },
	{ value: "reset", description: "Resync transcript.jsonl back to Pi's unedited branch" },
	{ value: "compact", description: "Configure auto-compaction policy (off | overflow | on)" },
	{ value: "bar", description: "Toggle the unified English Freehand footer bar (on | off)" },
	{ value: "prompt", description: "Inspect the current Freehand system prompt" },
	{ value: "help", description: "Show /freehand command reference" },
];

/** Sanitize a session ID into a filesystem-safe directory name. */
function sanitizeSessionId(rawId: string): string {
	const cleaned = rawId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
	return cleaned.length > 0 ? cleaned : "default";
}

/** Extract current non-system conversation messages from Pi's active session branch. */
function getBranchConversationMessages(ctx: ExtensionContext): AgentMessage[] {
	try {
		const projection = ctx.sessionManager.buildSessionProjection();
		return projection.messages.filter((m) => m.role !== "system");
	} catch {
		return [];
	}
}

/** Read the latest persisted FreehandSessionState on the current branch, if any. */
function readPersistedState(ctx: ExtensionContext): FreehandSessionState | undefined {
	const branch = ctx.sessionManager.getBranch();
	let latest: FreehandSessionState | undefined;
	for (const entry of branch) {
		if (entry.type === "custom" && entry.customType === STATE_ENTRY_TYPE && entry.data) {
			latest = entry.data as FreehandSessionState;
		}
	}
	return latest;
}

/** Compute the Freehand session workspace root directory inside Pi's agent dir. */
function getFreehandSessionDir(sessionId: string): string {
	return join(getAgentDir(), "freehand", "sessions", sanitizeSessionId(sessionId));
}

export default function freehandExtension(pi: ExtensionAPI): void {
	let settings: FreehandSettings = { ...DEFAULT_SETTINGS, extraTools: [...DEFAULT_SETTINGS.extraTools] };
	let enabled = false;
	let toolsBeforeFreehand: string[] | undefined;
	let manager: TranscriptManager | null = null;
	let startupNarrowHandle: ReturnType<typeof setImmediate> | undefined;
	const chrome = new FreehandChromeController();

	// CLI flags: --freehand forces ON, --no-freehand forces OFF.
	pi.registerFlag("freehand", {
		description: "Start session in Freehand mode (minimal prompt, single bash tool, editable transcript)",
		type: "boolean",
		default: false,
	});
	pi.registerFlag("no-freehand", {
		description: "Start session in standard Pi mode even when pi-freehand.enabledByDefault is true",
		type: "boolean",
		default: false,
	});

	registerFreehandEntryRenderers(pi);

	function getFooterState(): FreehandFooterState {
		return {
			enabled,
			showBar: settings.showWidget,
			autoCompaction: settings.autoCompaction,
			meta: manager?.meta ?? null,
		};
	}

	function getActiveFreehandToolNames(): string[] {
		const known = new Set(pi.getAllTools().map((t) => t.name));
		const baseShell = known.has("bash") ? "bash" : known.has("powershell") ? "powershell" : "bash";
		const extras = settings.extraTools.filter((name) => name !== baseShell && known.has(name));
		return [baseShell, ...extras];
	}

	function persistState(): void {
		pi.appendEntry<FreehandSessionState>(STATE_ENTRY_TYPE, {
			enabled,
			autoCompaction: settings.autoCompaction,
			showWidget: settings.showWidget,
			toolsBeforeFreehand,
		});
	}

	function refreshChrome(ctx: ExtensionContext): void {
		chrome.sync(ctx, getFooterState);
	}

	function ensureManager(ctx: ExtensionContext, loadFromDisk = false): TranscriptManager {
		const sessionId = ctx.sessionManager.getSessionId() || "ephemeral";
		const sessionDir = getFreehandSessionDir(sessionId);

		if (!manager || manager.sessionDir !== sessionDir) {
			manager = new TranscriptManager({
				sessionDir,
				sessionId,
				cwd: ctx.cwd,
				contextWindow: ctx.model?.contextWindow ?? null,
				imageMaxBytes: settings.imageMaxBytes,
			});
			const loaded = loadFromDisk ? manager.loadExistingState(ctx.model) : false;
			if (!loaded) {
				const existing = getBranchConversationMessages(ctx);
				manager.resetFromMessages(existing);
			}
		} else {
			manager.configure({
				cwd: ctx.cwd,
				imageMaxBytes: settings.imageMaxBytes,
				contextWindow: ctx.model?.contextWindow ?? null,
			});
		}

		return manager;
	}

	function captureExtraToolsIntoBackup(currentTools: string[], freehandTools: string[]): void {
		const freehandSet = new Set(freehandTools);
		const existing = new Set(toolsBeforeFreehand ?? []);
		for (const name of currentTools) {
			if (!freehandSet.has(name)) {
				existing.add(name);
			}
		}
		for (const name of freehandTools) {
			existing.add(name);
		}
		if (existing.size > 0) {
			toolsBeforeFreehand = Array.from(existing);
		}
	}

	function enforceFreehandTools(): string[] {
		const target = getActiveFreehandToolNames();
		const current = pi.getActiveTools();
		const matches = current.length === target.length && target.every((t, i) => current[i] === t);
		if (!matches) {
			captureExtraToolsIntoBackup(current, target);
			pi.setActiveTools(target);
		}
		return target;
	}

	function activateFreehand(ctx: ExtensionContext, options?: { notify?: boolean; loadFromDisk?: boolean }): void {
		if (toolsBeforeFreehand === undefined) {
			toolsBeforeFreehand = pi.getActiveTools();
		}
		enabled = true;
		const m = ensureManager(ctx, options?.loadFromDisk ?? false);
		enforceFreehandTools();
		m.saveState();
		refreshChrome(ctx);

		if (options?.notify && ctx.hasUI) {
			ctx.ui.notify(
				`Freehand mode ON · single bash tool · editable transcript: ${m.transcriptPath}`,
				"info",
			);
		}
	}

	function deactivateFreehand(ctx: ExtensionContext, options?: { notify?: boolean }): void {
		enabled = false;
		const targetTools =
			toolsBeforeFreehand && toolsBeforeFreehand.length > 0 ? toolsBeforeFreehand : FALLBACK_STANDARD_TOOLS;
		pi.setActiveTools(targetTools);
		toolsBeforeFreehand = undefined;
		manager?.saveState();
		refreshChrome(ctx);

		if (options?.notify && ctx.hasUI) {
			ctx.ui.notify("Freehand mode OFF · standard Pi tools and prompt restored.", "info");
		}
	}

	function toggleFreehand(ctx: ExtensionContext): void {
		if (enabled) {
			deactivateFreehand(ctx, { notify: true });
		} else {
			activateFreehand(ctx, { notify: true });
		}
		persistState();
	}

	function formatStatusReport(ctx: ExtensionContext): string {
		const m = manager;
		const lines = [
			`Mode: ${enabled ? "ON (Freehand)" : "OFF (Standard Pi)"}`,
			`Active tools: ${pi.getActiveTools().join(", ") || "(none)"}`,
			`Auto-compaction: ${settings.autoCompaction}`,
			`Bash default timeout: ${settings.bashTimeoutSeconds > 0 ? `${settings.bashTimeoutSeconds}s` : "Pi default"}`,
			`Freehand footer bar: ${settings.showWidget ? "on" : "off"} · status line: ${settings.statusLine ? "on" : "off"}`,
		];

		if (m) {
			const active = m.getActiveEntries(ctx.model);
			const totalIn = m.meta.inputTokens;
			const hitRate = totalIn > 0 ? `${Math.round((m.meta.cacheReadTokens / totalIn) * 100)}%` : "n/a";
			lines.push(
				`Transcript: ${m.transcriptPath}`,
				`Active entries: ${active.length} (${m.getLogRecordCount()} log lines) · edits: ${m.meta.transcriptEdits} · reverts: ${m.meta.transcriptReverts}`,
				`Turns: ${m.meta.turn} · bash calls: ${m.meta.bashCalls}`,
				`Tokens: in ${formatInt(totalIn)} (cache_read ${formatInt(m.meta.cacheReadTokens)} [${hitRate}], cache_write ${formatInt(m.meta.cacheWriteTokens)}) · out ${formatInt(m.meta.outputTokens)}`,
				`Cost: $${m.meta.costUsd.toFixed(4)} · context: ${formatCompactTokens(m.meta.contextEstimate ?? m.meta.lastContextTokens)}${m.meta.contextWindow ? `/${formatCompactTokens(m.meta.contextWindow)}` : ""}`,
			);
		}
		return lines.join("\n");
	}

	// ---- Lifecycle hooks -------------------------------------------------------------------- //

	pi.on("session_start", (event, ctx) => {
		settings = loadFreehandSettingsFromContext(ctx);
		manager = null;
		toolsBeforeFreehand = undefined;

		const persisted = readPersistedState(ctx);
		if (persisted) {
			settings = {
				...settings,
				autoCompaction: persisted.autoCompaction ?? settings.autoCompaction,
				showWidget: persisted.showWidget ?? settings.showWidget,
			};
			toolsBeforeFreehand = persisted.toolsBeforeFreehand;
		}

		const forceOff = pi.getFlag("no-freehand") === true;
		const forceOn = pi.getFlag("freehand") === true;
		const shouldEnable = forceOff
			? false
			: forceOn
				? true
				: persisted !== undefined
					? persisted.enabled
					: settings.enabledByDefault;

		const loadFromDisk = event.reason === "resume" || event.reason === "reload";
		if (shouldEnable) {
			activateFreehand(ctx, { notify: false, loadFromDisk });
			// Re-apply after later-loaded extensions finish registering tools/footers in session_start:
			// - narrows active tools to bash while preserving other extensions' tools for /freehand off
			// - ensures our unified English Freehand footer replaces any other extension's footer
			startupNarrowHandle = setImmediate(() => {
				startupNarrowHandle = undefined;
				if (enabled) {
					enforceFreehandTools();
					chrome.assertFooterOwnership(ctx, getFooterState);
				}
			});
		} else {
			enabled = false;
			refreshChrome(ctx);
		}
	});

	pi.on("session_shutdown", () => {
		if (startupNarrowHandle !== undefined) {
			clearImmediate(startupNarrowHandle);
			startupNarrowHandle = undefined;
		}
		chrome.dispose();
		manager?.saveState();
		manager = null;
	});

	pi.on("session_info_changed", () => {
		if (enabled) chrome.requestRender();
	});

	pi.on("thinking_level_select", () => {
		if (enabled) chrome.requestRender();
	});

	pi.on("session_tree", (_event, ctx) => {
		const persisted = readPersistedState(ctx);
		if (persisted) {
			settings = {
				...settings,
				autoCompaction: persisted.autoCompaction ?? settings.autoCompaction,
				showWidget: persisted.showWidget ?? settings.showWidget,
			};
			toolsBeforeFreehand = persisted.toolsBeforeFreehand;
			if (persisted.enabled && !enabled) {
				activateFreehand(ctx);
			} else if (!persisted.enabled && enabled) {
				deactivateFreehand(ctx);
			}
		}

		if (enabled) {
			const m = ensureManager(ctx);
			m.resetFromMessages(getBranchConversationMessages(ctx));
			refreshChrome(ctx);
		}
	});

	pi.on("model_select", (event, ctx) => {
		if (!manager) return;
		manager.configure({ contextWindow: event.model.contextWindow });
		manager.saveState();
		refreshChrome(ctx);
	});

	pi.on("session_before_compact", (event) => {
		if (!enabled) return;
		if (event.reason === "manual") return;
		if (event.reason === "threshold" && settings.autoCompaction !== "on") {
			return { cancel: true };
		}
		if (event.reason === "overflow" && settings.autoCompaction === "off") {
			return { cancel: true };
		}
	});

	pi.on("session_compact", (_event, ctx) => {
		if (!enabled || !manager) return;
		const compactedMessages = getBranchConversationMessages(ctx);
		manager.resetFromMessages(compactedMessages);
		manager.queueNote("[harness] session was compacted; transcript.jsonl was resynced to the compacted context.");
		manager.saveState();
		refreshChrome(ctx);
	});

	// Apply default timeout on Pi's built-in bash tool when omitted by the model.
	pi.on("tool_call", (event) => {
		if (!enabled || settings.bashTimeoutSeconds <= 0) return;
		if (isToolCallEventType("bash", event) && event.input.timeout === undefined) {
			event.input.timeout = settings.bashTimeoutSeconds;
		}
	});

	pi.on("tool_execution_end", (event) => {
		if (!enabled || !manager) return;
		if (event.toolName === "bash" || event.toolName === "powershell") {
			manager.meta.bashCalls += 1;
		}
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (!enabled) return;

		const m = ensureManager(ctx);
		const activeTools = enforceFreehandTools();

		const systemPrompt = buildFreehandPrompt({
			transcriptPath: m.transcriptPath,
			tools: activeTools,
			interactive: ctx.hasUI,
			projectContextFiles: settings.includeProjectContext
				? event.systemPromptOptions.contextFiles?.map((f) => ({ path: f.path, content: f.content }))
				: undefined,
		});

		return { systemPrompt };
	});

	pi.on("context", (event, ctx) => {
		if (!enabled) return;

		const m = ensureManager(ctx);
		// 1. Adopt any external/human edits made between turns before ingesting new messages.
		const editCheck = m.detectAndApplyEdits("before-call", ctx.model);
		if (editCheck.applied) {
			pi.appendEntry(EDIT_ENTRY_TYPE, editCheck.applied);
		}

		// 2. Append any newly arrived Pi messages (new user prompt, steering, !bash) or resync on rewind.
		m.syncWithSourceMessages(event.messages);

		// 3. Flush queued harness notes so transcript.jsonl matches exactly what is sent to the model.
		m.flushNotes();
		m.saveState();
		refreshChrome(ctx);

		return { messages: m.getActiveMessages(ctx.model) };
	});

	pi.on("turn_end", (event, ctx) => {
		if (!enabled || !manager) return;
		if (event.message.role !== "assistant") return;

		const assistant = event.message as AssistantMessage;

		// Handle API errors: if an unverified transcript edit caused the failure, revert automatically.
		if (assistant.stopReason === "error") {
			manager.markSourceMessageSkipped(assistant);
			for (const tr of event.toolResults) manager.markSourceMessageSkipped(tr);

			if (manager.meta.editedPending) {
				const reason = assistant.errorMessage ?? "provider rejected edited transcript";
				const reverted = manager.revertToLastGood(reason, ctx.model);
				if (reverted) {
					pi.appendEntry(REVERT_ENTRY_TYPE, reverted);
					if (ctx.hasUI) {
						ctx.ui.notify(`Freehand reverted transcript after API error: ${reason.slice(0, 120)}`, "warning");
					}
				}
			}
			manager.saveState();
			refreshChrome(ctx);
			return;
		}

		// Handle user interruption without corrupting the transcript or advancing turn accounting prematurely.
		if (assistant.stopReason === "aborted") {
			const editCheck = manager.detectAndApplyEdits("mid-turn", ctx.model);
			if (editCheck.applied) {
				pi.appendEntry(EDIT_ENTRY_TYPE, editCheck.applied);
			}
			manager.markSourceMessageSkipped(assistant);
			for (const tr of event.toolResults) manager.markSourceMessageSkipped(tr);
			manager.queueNote("[harness] the user interrupted your previous turn.");
			manager.flushNotes();
			manager.saveState();
			refreshChrome(ctx);
			return;
		}

		// Successful model response: the transcript sent into this turn was accepted by the API.
		// Record usage first, then check whether bash edited transcript.jsonl mid-turn.
		recordTurnUsage(manager.meta, assistant.usage, ctx.model?.contextWindow ?? null);

		// Snapshot the pre-edit accepted state before applying any mid-turn edit.
		manager.markAccepted();

		// CRITICAL ORDER: detect mid-turn edits made via bash BEFORE appending this turn's messages
		// so the append-only prefix hash still matches what was on disk before bash ran.
		const editCheck = manager.detectAndApplyEdits("mid-turn", ctx.model);
		if (editCheck.applied) {
			pi.appendEntry(EDIT_ENTRY_TYPE, editCheck.applied);
		}

		// Append this turn's assistant reply and tool results incrementally.
		manager.appendMessages([assistant, ...event.toolResults], true);

		// Flush any harness notes combined with the one-line cache-aware resource meter
		// (splitting cache_read and cache_write) as a single compact entry.
		manager.flushNotesWithStatusLine(settings.statusLine ? formatStatusLine(manager.meta) : undefined);

		// If no unverified mid-turn edit occurred, advance transcript.last_good.json to include
		// this completed turn so any future between-turn edit reverts cleanly to after this turn.
		if (!manager.meta.editedPending) {
			manager.markAccepted();
		}

		manager.saveState();
		refreshChrome(ctx);
	});

	// ---- Shortcuts & Slash Commands --------------------------------------------------------- //

	pi.registerShortcut(Key.ctrlAlt("f"), {
		description: "Toggle Freehand mode",
		handler: async (ctx) => toggleFreehand(ctx),
	});

	pi.registerCommand("freehand", {
		description: "Control Freehand mode (on|off|status|meter|inspect|edit|revert|reset|compact|bar|prompt)",
		getArgumentCompletions(prefix: string): AutocompleteItem[] | null {
			const trimmed = prefix.trimStart();
			if (trimmed.startsWith("compact ")) {
				const sub = trimmed.slice("compact ".length);
				const modes: AutoCompactionMode[] = ["off", "overflow", "on"];
				const items = modes
					.filter((m) => m.startsWith(sub))
					.map((m) => ({ value: `compact ${m}`, label: `compact ${m}`, description: `Set auto-compaction to ${m}` }));
				return items.length > 0 ? items : null;
			}
			if (trimmed.startsWith("bar ") || trimmed.startsWith("widget ")) {
				const cmdPrefix = trimmed.startsWith("bar ") ? "bar " : "widget ";
				const sub = trimmed.slice(cmdPrefix.length);
				const items = ["on", "off"]
					.filter((v) => v.startsWith(sub))
					.map((v) => ({
						value: `${cmdPrefix}${v}`,
						label: `${cmdPrefix}${v}`,
						description: `Turn Freehand footer bar ${v}`,
					}));
				return items.length > 0 ? items : null;
			}
			const matches = SUBCOMMANDS.filter((c) => c.value.startsWith(trimmed)).map((c) => ({
				value: c.value,
				label: c.value,
				description: c.description,
			}));
			return matches.length > 0 ? matches : null;
		},

		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] ?? "toggle").toLowerCase();
			const arg = parts[1]?.toLowerCase();

			switch (sub) {
				case "toggle":
					toggleFreehand(ctx);
					return;

				case "on":
					if (!enabled) {
						activateFreehand(ctx, { notify: true });
						persistState();
					} else {
						ctx.ui.notify("Freehand mode is already ON.", "info");
					}
					return;

				case "off":
					if (enabled) {
						deactivateFreehand(ctx, { notify: true });
						persistState();
					} else {
						ctx.ui.notify("Freehand mode is already OFF.", "info");
					}
					return;

				case "status":
					ctx.ui.notify(formatStatusReport(ctx), "info");
					return;

				case "meter": {
					const m = manager ?? ensureManager(ctx);
					ctx.ui.notify(formatStatusLine(m.meta), "info");
					return;
				}

				case "path": {
					const m = manager ?? ensureManager(ctx);
					ctx.ui.notify(`Transcript: ${m.transcriptPath}\nSession:    ${m.sessionDir}`, "info");
					return;
				}

				case "inspect": {
					const m = manager ?? ensureManager(ctx);
					await openTranscriptInspector(ctx, m, ctx.model);
					return;
				}

				case "edit": {
					if (!ctx.hasUI) {
						ctx.ui.notify("/freehand edit requires an interactive UI.", "warning");
						return;
					}
					const m = manager ?? ensureManager(ctx);
					const current = existsSync(m.transcriptPath) ? readFileSync(m.transcriptPath, "utf8") : "";
					const edited = await ctx.ui.editor(`Edit ${m.transcriptPath}`, current);
					if (edited === undefined || edited === current) {
						ctx.ui.notify("Transcript unchanged.", "info");
						return;
					}
					writeFileSync(m.transcriptPath, edited, "utf8");
					const res = m.detectAndApplyEdits("between-turns", ctx.model);
					if (res.applied) {
						pi.appendEntry(EDIT_ENTRY_TYPE, res.applied);
						m.saveState();
						refreshChrome(ctx);
						ctx.ui.notify(
							`Applied manual transcript edit (${res.applied.itemsBefore} → ${res.applied.itemsAfter} items).`,
							"info",
						);
					} else if (res.errorNote) {
						ctx.ui.notify(res.errorNote, "error");
					}
					return;
				}

				case "revert": {
					const m = manager ?? ensureManager(ctx);
					const reverted = m.revertToLastGood("manual /freehand revert", ctx.model);
					if (reverted) {
						pi.appendEntry(REVERT_ENTRY_TYPE, reverted);
						refreshChrome(ctx);
						ctx.ui.notify(`Reverted transcript to last accepted snapshot (${reverted.itemsRestored} items).`, "info");
					} else {
						ctx.ui.notify("No last-good snapshot available to revert to.", "warning");
					}
					return;
				}

				case "reset": {
					const m = manager ?? ensureManager(ctx);
					const branchMessages = getBranchConversationMessages(ctx);
					m.resetFromMessages(branchMessages);
					refreshChrome(ctx);
					ctx.ui.notify(`Reset transcript.jsonl to Pi's active branch (${branchMessages.length} messages).`, "info");
					return;
				}

				case "compact": {
					if (!arg) {
						ctx.ui.notify(
							`Auto-compaction policy: ${settings.autoCompaction} (use: /freehand compact off|overflow|on)`,
							"info",
						);
						return;
					}
					if (arg !== "off" && arg !== "overflow" && arg !== "on") {
						ctx.ui.notify("Invalid compaction mode. Choose: off | overflow | on", "error");
						return;
					}
					settings = { ...settings, autoCompaction: arg };
					persistState();
					refreshChrome(ctx);
					ctx.ui.notify(`Freehand auto-compaction set to: ${arg}`, "info");
					return;
				}

				case "bar":
				case "widget": {
					const next = arg === "on" ? true : arg === "off" ? false : !settings.showWidget;
					settings = { ...settings, showWidget: next };
					persistState();
					refreshChrome(ctx);
					ctx.ui.notify(`Freehand footer bar: ${next ? "ON" : "OFF"}`, "info");
					return;
				}

				case "prompt": {
					const m = manager ?? ensureManager(ctx);
					const preview = buildFreehandPrompt({
						transcriptPath: m.transcriptPath,
						tools: getActiveFreehandToolNames(),
						interactive: ctx.hasUI,
					});
					ctx.ui.notify(preview, "info");
					return;
				}

				case "help": {
					const helpText = SUBCOMMANDS.map((c) => `  /freehand ${c.value.padEnd(9, " ")} ${c.description}`).join("\n");
					ctx.ui.notify(`pi-freehand commands (shortcut: Ctrl+Alt+F):\n${helpText}`, "info");
					return;
				}

				default:
					ctx.ui.notify(`Unknown subcommand "${sub}". Run /freehand help for usage.`, "warning");
			}
		},
	});
}
