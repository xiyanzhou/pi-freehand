/**
 * Shared TypeScript definitions for the pi-freehand extension.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";

/** Automatic compaction policy while Freehand mode is active. */
export type AutoCompactionMode = "off" | "overflow" | "on";

/** Resolved extension settings merged from defaults, global settings, and trusted project settings. */
export interface FreehandSettings {
	/** Whether Freehand mode activates automatically on session start unless overridden by flags or session state. */
	enabledByDefault: boolean;
	/** Default timeout in seconds injected into Pi's built-in bash tool when the model omits timeout (0 = no default override). */
	bashTimeoutSeconds: number;
	/** Maximum image file size in bytes when loading images from path or data URL. */
	imageMaxBytes: number;
	/** Whether to append the one-line resource meter after every turn. */
	statusLine: boolean;
	/** Automatic compaction behavior while Freehand mode is active. */
	autoCompaction: AutoCompactionMode;
	/** Whether to show the compact Freehand context meter bar widget in TUI mode. */
	showWidget: boolean;
	/** Whether to append trusted project context files (e.g. AGENTS.md) to the Freehand system prompt. */
	includeProjectContext: boolean;
	/** Optional additional tool names kept active alongside bash. */
	extraTools: string[];
}

/** Per-session cumulative telemetry and meter state persisted in .state/meta.json. */
export interface FreehandMeta {
	version: string;
	sessionId: string;
	startedAt: number;
	turn: number;
	modelCalls: number;
	bashCalls: number;
	transcriptEdits: number;
	transcriptReverts: number;
	/** Cumulative total input tokens (uncached + cacheRead + cacheWrite). */
	inputTokens: number;
	/** Cumulative cache-read input tokens. */
	cacheReadTokens: number;
	/** Cumulative cache-write input tokens. */
	cacheWriteTokens: number;
	/** Cumulative output tokens (including reasoning tokens when reported). */
	outputTokens: number;
	/** Cumulative session cost in USD. */
	costUsd: number;
	/** Whether cost figures are known for the active model(s). */
	costKnown: boolean;
	/** Last request's total prompt context tokens. */
	lastContextTokens: number;
	/** Last request's cache-read tokens. */
	lastCacheReadTokens: number;
	/** Last request's cache-write tokens. */
	lastCacheWriteTokens: number;
	/** Last request's uncached input tokens. */
	lastUncachedInputTokens: number;
	/** Estimated context tokens after a transcript edit, cleared on the next real model response. */
	contextEstimate: number | null;
	/** Active context window size in tokens, if known. */
	contextWindow: number | null;
	/** Last observed context shrink percentage (e.g. -64) for brief UI highlight. */
	lastEditDeltaPercent: number | null;
	/** Number of source Pi messages already ingested into the transcript log. */
	sourceWatermark: number;
	/** Next monotonically increasing integer ID to assign to a transcript.jsonl record. */
	nextEntryId: number;
	/** Whether an unverified transcript edit is awaiting API acceptance. */
	editedPending: boolean;
}

/** Persisted branch-relative extension state stored via pi.appendEntry("freehand-state", ...). */
export interface FreehandSessionState {
	enabled: boolean;
	autoCompaction: AutoCompactionMode;
	showWidget: boolean;
	toolsBeforeFreehand?: string[];
}

/** Basic dimensions and size metadata for an image attached by the model. */
export interface ImageMetrics {
	kb: number;
	width?: number;
	height?: number;
}

/** Summary of an applied transcript edit (for UI cards, audit log, and harness notes). */
export interface TranscriptEditEvent {
	when: "mid-turn" | "before-call" | "between-turns" | "manual";
	mode: "append" | "rewrite";
	patchIds: number[];
	ranges: Array<[number, number]>;
	itemsBefore: number;
	itemsAfter: number;
	bytesBefore: number;
	bytesAfter: number;
	tokensBefore: number | null;
	tokensAfterEst: number | null;
	imagesBefore: number;
	imagesAfter: number;
	viewedImages: ImageMetrics[] | null;
	tailPreserved: number;
	timestamp: number;
}

/** Summary of a transcript revert after an API rejection or manual /freehand revert. */
export interface TranscriptRevertEvent {
	reason: string;
	itemsRestored: number;
	timestamp: number;
}

/** Metadata stripped from transcript.jsonl to keep the model-facing file compact, restored when sending to Pi. */
export interface EntrySidecarMeta {
	role: AgentMessage["role"];
	timestamp: number;
	api?: string;
	provider?: string;
	model?: string;
	responseModel?: string;
	responseId?: string;
	providerThinkingLevel?: string;
	thinkingLevel?: string;
	stopReason?: string;
	rawStopReason?: string;
	endTurn?: boolean;
	usage?: unknown;
	customType?: string;
	display?: boolean;
	excludeFromContext?: boolean;
	command?: string;
	exitCode?: number;
	cancelled?: boolean;
	truncated?: boolean;
	fullOutputPath?: string;
	fromId?: string | null;
	tokensBefore?: number;
}
