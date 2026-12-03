/**
 * Append-only JSONL editable transcript manager for pi-freehand.
 *
 * Design goals:
 * - Zero full-file rewrites on normal turns: each turn appends only new lines to transcript.jsonl.
 * - Append-only range replacement: the model can prune or summarize entries [start, end] by
 *   appending a single JSON line {"replaces":[start,end],"role":"user","content":"..."} without
 *   risking JSON escaping corruption on multi-megabyte histories.
 * - Compact model-facing file: noisy internal metadata (usage, details, opaque thinking/thought
 *   signatures) is kept in a sidecar store and seamlessly reattached to untouched entries so
 *   provider prompt caching and reasoning continuity stay intact.
 * - Full safety: pre-flight tool-call/tool-result pairing validation plus automatic revert to
 *   .state/transcript.last_good.json if an API call rejects an edited transcript.
 */

import { createHash } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
	AssistantMessage,
	ImageContent,
	Model,
	TextContent,
	ThinkingContent,
	ToolCall,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "@earendil-works/pi-ai";
import { createInitialMeta } from "./meter.ts";
import type {
	EntrySidecarMeta,
	FreehandMeta,
	ImageMetrics,
	TranscriptEditEvent,
	TranscriptRevertEvent,
} from "./types.ts";

const IMAGE_TOKENS_EST = 1_500;
const VIEW_LABEL_CHARS = 400;

interface BlockSignature {
	index: number;
	type: string;
	textSignature?: string;
	thinkingSignature?: string;
	thoughtSignature?: string;
	redacted?: boolean;
}

interface StoredSidecar extends EntrySidecarMeta {
	signatures?: BlockSignature[];
}

/** Disk representation of a single message entry in transcript.jsonl. */
export interface TranscriptMessageRecord {
	kind: "message";
	id: number;
	role: string;
	content: unknown;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
}

/** Disk representation of an append-only range replacement patch in transcript.jsonl. */
export interface TranscriptPatchRecord {
	kind: "patch";
	id: number;
	start: number;
	end: number;
	replacements: Array<{
		role?: string;
		content: unknown;
		toolCallId?: string;
		toolName?: string;
		isError?: boolean;
	}>;
}

export type TranscriptLogRecord = TranscriptMessageRecord | TranscriptPatchRecord;

export interface ActiveEntry {
	id: number;
	record: TranscriptMessageRecord;
	message: AgentMessage;
}

export interface EditCheckResult {
	changed: boolean;
	applied?: TranscriptEditEvent;
	note?: string;
	errorNote?: string;
}

interface SidecarStoreFile {
	sidecars: Record<string, StoredSidecar>;
	absorbedKeys: string[];
	sourceFirstKey: string | null;
}

interface LastGoodSnapshot {
	records: TranscriptLogRecord[];
	sidecars: Record<string, StoredSidecar>;
	nextEntryId: number;
}

/** Compute SHA-256 hex digest of a Buffer or UTF-8 string. */
export function sha256(data: Buffer | string): string {
	return createHash("sha256").update(data).digest("hex");
}

/** Atomically write a UTF-8 file via temporary sibling and rename. */
function atomicWriteText(filePath: string, content: string): void {
	const tmp = `${filePath}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
	writeFileSync(tmp, content, "utf8");
	renameSync(tmp, filePath);
}

/** Build a stable identity key for deduplicating Pi source messages across turn_end and context hooks. */
export function getMessageIdentityKey(message: AgentMessage): string {
	const role = message.role;
	const ts = typeof (message as { timestamp?: unknown }).timestamp === "number"
		? (message as { timestamp: number }).timestamp
		: 0;
	if (role === "toolResult") {
		const tr = message as ToolResultMessage;
		return `toolResult:${tr.toolCallId}:${ts}`;
	}
	if (role === "assistant") {
		const am = message as AssistantMessage;
		const respId = am.responseId ?? "";
		return `assistant:${ts}:${respId}:${am.content.length}`;
	}
	if (role === "custom") {
		const cm = message as { customType?: string; content?: unknown };
		return `custom:${cm.customType ?? ""}:${ts}:${sha256(JSON.stringify(cm.content ?? "")).slice(0, 12)}`;
	}
	if (role === "bashExecution") {
		const bm = message as { command?: string };
		return `bashExecution:${ts}:${sha256(bm.command ?? "").slice(0, 12)}`;
	}
	const contentHash = sha256(JSON.stringify((message as { content?: unknown }).content ?? "")).slice(0, 12);
	return `${role}:${ts}:${contentHash}`;
}

/** Detect image MIME type from file header magic bytes. */
export function detectImageMime(buffer: Buffer): string | null {
	if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
		return "image/png";
	}
	if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
		return "image/jpeg";
	}
	if (
		buffer.length >= 6 &&
		(buffer.subarray(0, 6).toString("ascii") === "GIF87a" || buffer.subarray(0, 6).toString("ascii") === "GIF89a")
	) {
		return "image/gif";
	}
	if (
		buffer.length >= 12 &&
		buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
		buffer.subarray(8, 12).toString("ascii") === "WEBP"
	) {
		return "image/webp";
	}
	return null;
}

/** Extract basic KB size and pixel dimensions from base64 image data. */
export function inspectImageMetrics(base64Data: string): ImageMetrics {
	const kb = Math.floor((base64Data.length * 3) / 4 / 1024);
	const out: ImageMetrics = { kb };
	let head: Buffer;
	try {
		const prefix = base64Data.slice(0, 87_384);
		head = Buffer.from(prefix, "base64");
	} catch {
		return out;
	}
	if (head.length >= 24 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
		out.width = head.readUInt32BE(16);
		out.height = head.readUInt32BE(20);
	} else if (
		head.length >= 10 &&
		(head.subarray(0, 6).toString("ascii") === "GIF87a" || head.subarray(0, 6).toString("ascii") === "GIF89a")
	) {
		out.width = head.readUInt16LE(6);
		out.height = head.readUInt16LE(8);
	} else if (head.length >= 12 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
		let i = 2;
		while (i + 9 < head.length && head[i] === 0xff) {
			const marker = head[i + 1]!;
			const len = head.readUInt16BE(i + 2);
			if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
				out.height = head.readUInt16BE(i + 5);
				out.width = head.readUInt16BE(i + 7);
				break;
			}
			if (len < 2) break;
			i += 2 + len;
		}
	}
	return out;
}

function parseDataUrl(url: string): { mimeType: string; data: string } | null {
	const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(url.trim());
	if (!match) return null;
	return { mimeType: match[1]!, data: match[2]!.replace(/\s+/g, "") };
}

/** Normalize any supported image block (Pi native, path shortcut, OpenAI, Anthropic) into Pi ImageContent. */
function normalizeImageBlock(
	part: Record<string, unknown>,
	cwd: string,
	imageMaxBytes: number,
): ImageContent {
	// 1. Local file path shorthand: { type: "image", path: "/path/to/img.png" }
	if (typeof part.path === "string" && part.path.trim().length > 0) {
		const rawPath = part.path.trim().replace(/^@/, "");
		const fullPath = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
		if (!existsSync(fullPath)) {
			throw new Error(`image file not found: ${fullPath}`);
		}
		const buf = readFileSync(fullPath);
		if (buf.length > imageMaxBytes) {
			throw new Error(`image file exceeds max size (${buf.length} > ${imageMaxBytes} bytes): ${fullPath}`);
		}
		const mimeType = detectImageMime(buf);
		if (!mimeType) {
			throw new Error(`unsupported or invalid image file (expected PNG/JPEG/GIF/WebP): ${fullPath}`);
		}
		return { type: "image", mimeType, data: buf.toString("base64") };
	}

	// 2. Pi native format: { type: "image", mimeType / mime_type, data }
	if (typeof part.data === "string" && part.data.length > 0) {
		const rawData = part.data.trim();
		const fromUrl = rawData.startsWith("data:") ? parseDataUrl(rawData) : null;
		const data = fromUrl ? fromUrl.data : rawData.replace(/\s+/g, "");
		const mimeType =
			(typeof part.mimeType === "string" && part.mimeType) ||
			(typeof part.mime_type === "string" && part.mime_type) ||
			fromUrl?.mimeType ||
			detectImageMime(Buffer.from(data.slice(0, 64), "base64")) ||
			"image/png";
		return { type: "image", mimeType, data };
	}

	// 3. Anthropic format: { type: "image", source: { type: "base64", media_type, data } }
	if (part.source && typeof part.source === "object") {
		const src = part.source as Record<string, unknown>;
		if (typeof src.data === "string" && src.data.length > 0) {
			const mimeType =
				(typeof src.media_type === "string" && src.media_type) ||
				(typeof src.mimeType === "string" && src.mimeType) ||
				"image/png";
			return { type: "image", mimeType, data: src.data.replace(/\s+/g, "") };
		}
	}

	// 4. OpenAI Responses / Chat format: { type: "input_image" | "image_url", image_url: "data:..." | { url: "data:..." } }
	const imageUrlField = part.image_url;
	const urlStr =
		typeof imageUrlField === "string"
			? imageUrlField
			: imageUrlField && typeof imageUrlField === "object" && typeof (imageUrlField as { url?: unknown }).url === "string"
				? (imageUrlField as { url: string }).url
				: null;
	if (urlStr) {
		const parsed = parseDataUrl(urlStr);
		if (!parsed) {
			throw new Error("image_url must be a base64 data:image/... URL");
		}
		return { type: "image", mimeType: parsed.mimeType, data: parsed.data };
	}

	throw new Error("invalid image block: provide path, data+mimeType, or data: image_url");
}

function isImageLikePart(part: Record<string, unknown>): boolean {
	return (
		part.type === "image" ||
		part.type === "input_image" ||
		part.type === "image_url"
	);
}

/** Normalize user or toolResult content blocks into valid Pi content. */
function normalizeUserOrToolContent(
	raw: unknown,
	requireArray: boolean,
	cwd: string,
	imageMaxBytes: number,
): string | Array<TextContent | ImageContent> {
	if (typeof raw === "string") {
		return requireArray ? [{ type: "text", text: raw }] : raw;
	}
	if (!Array.isArray(raw)) {
		const text = raw === undefined || raw === null ? "" : String(raw);
		return requireArray ? [{ type: "text", text }] : text;
	}

	const blocks: Array<TextContent | ImageContent> = [];
	for (const item of raw) {
		if (typeof item === "string") {
			blocks.push({ type: "text", text: item });
			continue;
		}
		if (!item || typeof item !== "object") continue;
		const part = item as Record<string, unknown>;
		if (isImageLikePart(part)) {
			blocks.push(normalizeImageBlock(part, cwd, imageMaxBytes));
			continue;
		}
		if (
			(part.type === "text" || part.type === "input_text" || part.type === "output_text" || part.type === undefined) &&
			typeof part.text === "string"
		) {
			const block: TextContent = { type: "text", text: part.text };
			if (typeof part.textSignature === "string") block.textSignature = part.textSignature;
			blocks.push(block);
		}
	}

	if (!requireArray && blocks.length === 1 && blocks[0]?.type === "text" && !blocks[0].textSignature) {
		return blocks[0].text;
	}
	return blocks;
}

/** Normalize assistant content into a valid Pi AssistantMessage content array. */
function normalizeAssistantContent(raw: unknown): Array<TextContent | ThinkingContent | ToolCall> {
	if (typeof raw === "string") {
		return [{ type: "text", text: raw }];
	}
	if (!Array.isArray(raw)) {
		return [{ type: "text", text: raw === undefined || raw === null ? "" : String(raw) }];
	}

	const blocks: Array<TextContent | ThinkingContent | ToolCall> = [];
	for (const item of raw) {
		if (typeof item === "string") {
			blocks.push({ type: "text", text: item });
			continue;
		}
		if (!item || typeof item !== "object") continue;
		const part = item as Record<string, unknown>;
		if (part.type === "toolCall" && typeof part.id === "string" && typeof part.name === "string") {
			const tc: ToolCall = {
				type: "toolCall",
				id: part.id,
				name: part.name,
				arguments:
					part.arguments && typeof part.arguments === "object" && !Array.isArray(part.arguments)
						? (part.arguments as ToolCall["arguments"])
						: {},
			};
			if (typeof part.thoughtSignature === "string") tc.thoughtSignature = part.thoughtSignature;
			if (typeof part.namespace === "string") tc.namespace = part.namespace;
			blocks.push(tc);
		} else if (part.type === "thinking" && typeof part.thinking === "string") {
			const th: ThinkingContent = { type: "thinking", thinking: part.thinking };
			if (typeof part.thinkingSignature === "string") th.thinkingSignature = part.thinkingSignature;
			if (typeof part.redacted === "boolean") th.redacted = part.redacted;
			blocks.push(th);
		} else if (
			(part.type === "text" || part.type === "output_text" || part.type === undefined) &&
			typeof part.text === "string"
		) {
			const txt: TextContent = { type: "text", text: part.text };
			if (typeof part.textSignature === "string") txt.textSignature = part.textSignature;
			blocks.push(txt);
		}
	}
	return blocks;
}

function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** Measure JSON character length (excluding base64 image payloads) and image count for token estimation. */
export function measureTextAndImages(messages: AgentMessage[]): { chars: number; images: number } {
	let images = 0;
	const stripped = messages.map((msg) => {
		const rawContent = (msg as { content?: unknown }).content;
		if (!Array.isArray(rawContent)) return msg;
		const cleanContent = rawContent.map((part) => {
			if (part && typeof part === "object" && (part as { type?: unknown }).type === "image") {
				images += 1;
				return { type: "image" };
			}
			return part;
		});
		return { ...msg, content: cleanContent };
	});
	return { chars: JSON.stringify(stripped).length, images };
}

/** Scale previous real context tokens proportionally by text size plus per-image token estimate. */
export function estimateTokensAfterEdit(
	tokensBefore: number,
	before: AgentMessage[],
	after: AgentMessage[],
): { estimate: number | null; imagesBefore: number; imagesAfter: number } {
	const b = measureTextAndImages(before);
	const a = measureTextAndImages(after);
	if (!tokensBefore || !b.chars) {
		return { estimate: null, imagesBefore: b.images, imagesAfter: a.images };
	}
	const textBefore = Math.max(tokensBefore - b.images * IMAGE_TOKENS_EST, 0);
	const est = Math.round((textBefore * a.chars) / b.chars + a.images * IMAGE_TOKENS_EST);
	return { estimate: est, imagesBefore: b.images, imagesAfter: a.images };
}

function flattenForImageCheck(messages: AgentMessage[]): Array<[kind: "t" | "i" | "u" | "o", val: string]> {
	const tokens: Array<["t" | "i" | "u" | "o", string]> = [];
	const walk = (value: unknown): void => {
		if (typeof value === "string") {
			tokens.push(["t", value]);
		} else if (Array.isArray(value)) {
			for (const item of value) walk(item);
		} else if (value && typeof value === "object") {
			const obj = value as Record<string, unknown>;
			if (obj.type === "image" && typeof obj.data === "string") {
				tokens.push(["i", obj.data]);
			} else if (obj.type === "text" && typeof obj.text === "string" && !("content" in obj)) {
				tokens.push(["t", obj.text]);
			} else {
				const own: Record<string, unknown> = {};
				for (const [k, v] of Object.entries(obj)) {
					if (k !== "content" && k !== "timestamp") own[k] = v;
				}
				tokens.push([own.role === "user" ? "u" : "o", JSON.stringify(own)]);
				if ("content" in obj) walk(obj.content);
			}
		}
	};
	for (const m of messages) walk(m);
	return tokens;
}

/**
 * Detect whether a transcript edit only attached image(s) (with optional short text labels),
 * mirroring Microsoft Freehand's viewed_images() detection for clean UI reporting.
 */
export function detectViewedImages(before: AgentMessage[], after: AgentMessage[]): ImageMetrics[] | null {
	const a = flattenForImageCheck(before);
	const b = flattenForImageCheck(after);
	const had = new Set(a.filter(([k]) => k === "i").map(([, d]) => d));
	const added = b.filter(([k, d]) => k === "i" && !had.has(d)).map(([, d]) => d);
	if (added.length === 0) return null;

	const aNoImg = a.filter(([k]) => k !== "i");
	const bNoImg = b.filter(([k]) => k !== "i");
	let idx = 0;
	let addedLabelChars = 0;
	for (const tok of bNoImg) {
		if (idx < aNoImg.length && aNoImg[idx]![0] === tok[0] && aNoImg[idx]![1] === tok[1]) {
			idx += 1;
		} else if (tok[0] === "t") {
			addedLabelChars += tok[1].length;
		} else if (tok[0] !== "u") {
			return null;
		}
	}
	if (idx < aNoImg.length || addedLabelChars > VIEW_LABEL_CHARS) return null;
	return added.map((data) => inspectImageMetrics(data));
}

/** Merge adjacent plain user messages cleanly for providers requiring alternating user/assistant turns. */
export function coalesceConsecutiveUserMessages(messages: AgentMessage[]): AgentMessage[] {
	const out: AgentMessage[] = [];
	for (const msg of messages) {
		const prev = out[out.length - 1];
		if (prev && prev.role === "user" && msg.role === "user") {
			const prevUser = prev as UserMessage;
			const nextUser = msg as UserMessage;
			if (typeof prevUser.content === "string" && typeof nextUser.content === "string") {
				prevUser.content = `${prevUser.content}\n\n${nextUser.content}`;
			} else {
				const prevBlocks: Array<TextContent | ImageContent> =
					typeof prevUser.content === "string" ? [{ type: "text", text: prevUser.content }] : [...prevUser.content];
				const nextBlocks: Array<TextContent | ImageContent> =
					typeof nextUser.content === "string" ? [{ type: "text", text: nextUser.content }] : [...nextUser.content];
				prevUser.content = [...prevBlocks, ...nextBlocks];
			}
			prevUser.timestamp = nextUser.timestamp;
			continue;
		}
		out.push(msg);
	}
	return out;
}

/**
 * Validate toolCall / toolResult pairing across an active entry list before sending to the API.
 * Returns null if valid, or a concise human/model-readable reason explaining what broke.
 */
export function validateToolPairing(entries: ActiveEntry[]): string | null {
	const pendingCalls = new Map<string, number>();

	for (const entry of entries) {
		const msg = entry.message;
		if (msg.role === "assistant") {
			if (pendingCalls.size > 0) {
				const [callId, ownerId] = pendingCalls.entries().next().value as [string, number];
				return `unpaired toolCall ${callId} in id ${ownerId} has no matching toolResult`;
			}
			const assistant = msg as AssistantMessage;
			for (const block of assistant.content) {
				if (block.type === "toolCall") {
					pendingCalls.set(block.id, entry.id);
				}
			}
			continue;
		}

		if (msg.role === "toolResult") {
			const tr = msg as ToolResultMessage;
			if (!pendingCalls.has(tr.toolCallId)) {
				return `orphaned toolResult ${tr.toolCallId} in id ${entry.id} has no preceding assistant toolCall`;
			}
			pendingCalls.delete(tr.toolCallId);
			continue;
		}

		// Any non-toolResult message while toolCalls are still open leaves those calls unpaired.
		if (pendingCalls.size > 0) {
			const [callId, ownerId] = pendingCalls.entries().next().value as [string, number];
			return `unpaired toolCall ${callId} in id ${ownerId} is followed by ${msg.role} id ${entry.id} before its toolResult`;
		}
	}

	if (pendingCalls.size > 0) {
		const [callId, ownerId] = pendingCalls.entries().next().value as [string, number];
		return `unpaired toolCall ${callId} in id ${ownerId} has no matching toolResult`;
	}

	return null;
}

/** Serialize one TranscriptLogRecord into a single JSONL line (without trailing newline). */
function serializeLogRecord(record: TranscriptLogRecord): string {
	if (record.kind === "message") {
		const obj: Record<string, unknown> = {
			id: record.id,
			role: record.role,
		};
		if (record.toolCallId !== undefined) obj.toolCallId = record.toolCallId;
		if (record.toolName !== undefined) obj.toolName = record.toolName;
		obj.content = record.content;
		if (record.isError !== undefined) obj.isError = record.isError;
		return JSON.stringify(obj);
	}
	const obj: Record<string, unknown> = {
		id: record.id,
		replaces: [record.start, record.end],
	};
	if (record.replacements.length === 1) {
		const r = record.replacements[0]!;
		if (r.role !== undefined) obj.role = r.role;
		if (r.toolCallId !== undefined) obj.toolCallId = r.toolCallId;
		if (r.toolName !== undefined) obj.toolName = r.toolName;
		obj.content = r.content;
		if (r.isError !== undefined) obj.isError = r.isError;
	} else if (record.replacements.length > 1) {
		obj.items = record.replacements;
	}
	return JSON.stringify(obj);
}

/**
 * Strip bulky internal Pi fields and opaque signatures from an AgentMessage for transcript.jsonl,
 * returning both the compact disk record and the sidecar metadata needed for lossless replay.
 */
function decomposeMessage(id: number, message: AgentMessage): { record: TranscriptMessageRecord; sidecar: StoredSidecar } {
	const ts = typeof (message as { timestamp?: unknown }).timestamp === "number"
		? (message as { timestamp: number }).timestamp
		: Date.now();

	if (message.role === "assistant") {
		const am = message as AssistantMessage;
		const signatures: BlockSignature[] = [];
		const compactContent = am.content.map((block, index) => {
			if (block.type === "thinking") {
				if (block.thinkingSignature || block.redacted) {
					signatures.push({
						index,
						type: "thinking",
						thinkingSignature: block.thinkingSignature,
						redacted: block.redacted,
					});
				}
				return { type: "thinking", thinking: block.thinking };
			}
			if (block.type === "toolCall") {
				if (block.thoughtSignature) {
					signatures.push({
						index,
						type: "toolCall",
						thoughtSignature: block.thoughtSignature,
					});
				}
				const out: Record<string, unknown> = {
					type: "toolCall",
					id: block.id,
					name: block.name,
					arguments: block.arguments,
				};
				if (block.namespace) out.namespace = block.namespace;
				return out;
			}
			if (block.textSignature) {
				signatures.push({ index, type: "text", textSignature: block.textSignature });
			}
			return { type: "text", text: block.text };
		});

		return {
			record: {
				kind: "message",
				id,
				role: "assistant",
				content: compactContent,
			},
			sidecar: {
				role: "assistant",
				timestamp: ts,
				api: am.api,
				provider: am.provider,
				model: am.model,
				responseModel: am.responseModel,
				responseId: am.responseId,
				providerThinkingLevel: am.providerThinkingLevel,
				thinkingLevel: am.thinkingLevel,
				stopReason: am.stopReason,
				rawStopReason: am.rawStopReason,
				endTurn: am.endTurn,
				usage: am.usage,
				signatures: signatures.length > 0 ? signatures : undefined,
			},
		};
	}

	if (message.role === "toolResult") {
		const tr = message as ToolResultMessage;
		return {
			record: {
				kind: "message",
				id,
				role: "toolResult",
				toolCallId: tr.toolCallId,
				toolName: tr.toolName,
				content: tr.content,
				isError: tr.isError,
			},
			sidecar: {
				role: "toolResult",
				timestamp: ts,
			},
		};
	}

	if (message.role === "user") {
		const um = message as UserMessage;
		return {
			record: {
				kind: "message",
				id,
				role: "user",
				content: um.content,
			},
			sidecar: {
				role: "user",
				timestamp: ts,
			},
		};
	}

	if (message.role === "custom") {
		const cm = message as { customType: string; content: string | Array<TextContent | ImageContent>; display: boolean };
		return {
			record: {
				kind: "message",
				id,
				role: "user",
				content: cm.content,
			},
			sidecar: {
				role: "custom",
				timestamp: ts,
				customType: cm.customType,
				display: cm.display,
			},
		};
	}

	if (message.role === "bashExecution") {
		const bm = message as {
			command: string;
			output: string;
			exitCode: number | undefined;
			cancelled: boolean;
			truncated: boolean;
			fullOutputPath?: string;
			excludeFromContext?: boolean;
		};
		const text = `Ran \`${bm.command}\`\n${bm.output}${bm.exitCode !== undefined ? `\n[exit ${bm.exitCode}]` : ""}`;
		return {
			record: {
				kind: "message",
				id,
				role: "user",
				content: text,
			},
			sidecar: {
				role: "bashExecution",
				timestamp: ts,
				command: bm.command,
				exitCode: bm.exitCode,
				cancelled: bm.cancelled,
				truncated: bm.truncated,
				fullOutputPath: bm.fullOutputPath,
				excludeFromContext: bm.excludeFromContext,
			},
		};
	}

	if (message.role === "compactionSummary") {
		const cs = message as { summary: string; tokensBefore: number };
		return {
			record: {
				kind: "message",
				id,
				role: "user",
				content: cs.summary,
			},
			sidecar: {
				role: "compactionSummary",
				timestamp: ts,
				tokensBefore: cs.tokensBefore,
			},
		};
	}

	if (message.role === "branchSummary") {
		const bs = message as { summary: string; fromId: string | null };
		return {
			record: {
				kind: "message",
				id,
				role: "user",
				content: bs.summary,
			},
			sidecar: {
				role: "branchSummary",
				timestamp: ts,
				fromId: bs.fromId,
			},
		};
	}

	// Fallback for any future custom AgentMessage role.
	return {
		record: {
			kind: "message",
			id,
			role: "user",
			content: typeof (message as { content?: unknown }).content === "string"
				? (message as { content: string }).content
				: JSON.stringify(message),
		},
		sidecar: {
			role: "user",
			timestamp: ts,
		},
	};
}

/** Reconstruct a valid Pi AgentMessage from a compact transcript record + optional sidecar metadata. */
function rehydrateMessage(
	record: TranscriptMessageRecord,
	sidecar: StoredSidecar | undefined,
	activeModel: Model<any> | undefined,
	cwd: string,
	imageMaxBytes: number,
): AgentMessage {
	const ts = sidecar?.timestamp ?? Date.now();

	// Preserve non-standard original roles when the entry was not modified into another role.
	if (sidecar?.role === "custom" && record.role === "user") {
		return {
			role: "custom",
			customType: sidecar.customType ?? "freehand-note",
			content: normalizeUserOrToolContent(record.content, false, cwd, imageMaxBytes),
			display: sidecar.display ?? false,
			timestamp: ts,
		} as AgentMessage;
	}

	if (sidecar?.role === "compactionSummary" && record.role === "user" && typeof record.content === "string") {
		return {
			role: "compactionSummary",
			summary: record.content,
			tokensBefore: sidecar.tokensBefore ?? 0,
			timestamp: ts,
		} as AgentMessage;
	}

	if (sidecar?.role === "branchSummary" && record.role === "user" && typeof record.content === "string") {
		return {
			role: "branchSummary",
			summary: record.content,
			fromId: sidecar.fromId ?? null,
			timestamp: ts,
		} as AgentMessage;
	}

	if (record.role === "assistant") {
		const content = normalizeAssistantContent(record.content);
		// Reattach opaque provider signatures onto matching untouched blocks.
		if (sidecar?.signatures) {
			for (const sig of sidecar.signatures) {
				const target = content[sig.index];
				if (!target || target.type !== sig.type) continue;
				if (target.type === "thinking") {
					if (sig.thinkingSignature && !target.thinkingSignature) target.thinkingSignature = sig.thinkingSignature;
					if (sig.redacted !== undefined && target.redacted === undefined) target.redacted = sig.redacted;
				} else if (target.type === "toolCall") {
					if (sig.thoughtSignature && !target.thoughtSignature) target.thoughtSignature = sig.thoughtSignature;
				} else if (target.type === "text") {
					if (sig.textSignature && !target.textSignature) target.textSignature = sig.textSignature;
				}
			}
		}

		const hasToolCalls = content.some((b) => b.type === "toolCall");
		return {
			role: "assistant",
			content,
			api: sidecar?.api ?? activeModel?.api ?? "openai-responses",
			provider: sidecar?.provider ?? activeModel?.provider ?? "openai",
			model: sidecar?.model ?? activeModel?.id ?? "unknown",
			...(sidecar?.responseModel ? { responseModel: sidecar.responseModel } : {}),
			...(sidecar?.responseId ? { responseId: sidecar.responseId } : {}),
			...(sidecar?.providerThinkingLevel ? { providerThinkingLevel: sidecar.providerThinkingLevel } : {}),
			...(sidecar?.thinkingLevel ? { thinkingLevel: sidecar.thinkingLevel } : {}),
			...(sidecar?.rawStopReason ? { rawStopReason: sidecar.rawStopReason } : {}),
			...(sidecar?.endTurn !== undefined ? { endTurn: sidecar.endTurn } : {}),
			usage: (sidecar?.usage as Usage | undefined) ?? emptyUsage(),
			stopReason: (sidecar?.stopReason as AssistantMessage["stopReason"] | undefined) ?? (hasToolCalls ? "toolUse" : "stop"),
			timestamp: ts,
		} as AssistantMessage;
	}

	if (record.role === "toolResult" || record.role === "tool") {
		const content = normalizeUserOrToolContent(record.content, true, cwd, imageMaxBytes) as Array<
			TextContent | ImageContent
		>;
		return {
			role: "toolResult",
			toolCallId: record.toolCallId ?? "",
			toolName: record.toolName ?? "bash",
			content,
			isError: Boolean(record.isError),
			timestamp: ts,
		} as ToolResultMessage;
	}

	// Default: treat "user", "developer", or unknown roles as UserMessage.
	return {
		role: "user",
		content: normalizeUserOrToolContent(record.content, false, cwd, imageMaxBytes),
		timestamp: ts,
	} as UserMessage;
}

/** Parse a single raw JSON object (from transcript.jsonl or rewritten JSON) into a log record. */
function parseRawObject(raw: unknown, fallbackId: number): TranscriptLogRecord {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("each entry must be a JSON object");
	}
	const obj = raw as Record<string, unknown>;
	const id = typeof obj.id === "number" && Number.isInteger(obj.id) && obj.id >= 0 ? obj.id : fallbackId;

	if ("replaces" in obj && obj.replaces !== undefined) {
		let start: number;
		let end: number;
		if (typeof obj.replaces === "number" && Number.isInteger(obj.replaces) && obj.replaces >= 0) {
			start = obj.replaces;
			end = obj.replaces;
		} else if (
			Array.isArray(obj.replaces) &&
			obj.replaces.length === 2 &&
			typeof obj.replaces[0] === "number" &&
			typeof obj.replaces[1] === "number" &&
			Number.isInteger(obj.replaces[0]) &&
			Number.isInteger(obj.replaces[1]) &&
			obj.replaces[0] >= 0 &&
			obj.replaces[1] >= obj.replaces[0]
		) {
			start = obj.replaces[0];
			end = obj.replaces[1];
		} else {
			throw new Error('replaces must be [start_id, end_id] with 0 <= start_id <= end_id');
		}

		const replacements: TranscriptPatchRecord["replacements"] = [];
		const rawList = Array.isArray(obj.items) ? obj.items : Array.isArray(obj.messages) ? obj.messages : null;
		if (rawList) {
			for (const item of rawList) {
				if (!item || typeof item !== "object" || Array.isArray(item)) {
					throw new Error("each replacement in items must be a JSON object");
				}
				const m = item as Record<string, unknown>;
				replacements.push({
					role: typeof m.role === "string" ? m.role : "user",
					content: m.content ?? "",
					...(typeof m.toolCallId === "string" ? { toolCallId: m.toolCallId } : {}),
					...(typeof m.toolName === "string" ? { toolName: m.toolName } : {}),
					...(typeof m.isError === "boolean" ? { isError: m.isError } : {}),
				});
			}
		} else if (obj.drop !== true && obj.content !== undefined && obj.content !== null && obj.content !== "") {
			replacements.push({
				...(typeof obj.role === "string" ? { role: obj.role } : {}),
				content: obj.content,
				...(typeof obj.toolCallId === "string" ? { toolCallId: obj.toolCallId } : {}),
				...(typeof obj.toolName === "string" ? { toolName: obj.toolName } : {}),
				...(typeof obj.isError === "boolean" ? { isError: obj.isError } : {}),
			});
		}

		return { kind: "patch", id, start, end, replacements };
	}

	const role = typeof obj.role === "string" ? obj.role : "user";
	return {
		kind: "message",
		id,
		role,
		content: obj.content ?? "",
		...(typeof obj.toolCallId === "string" ? { toolCallId: obj.toolCallId } : {}),
		...(typeof obj.toolName === "string" ? { toolName: obj.toolName } : {}),
		...(typeof obj.isError === "boolean" ? { isError: obj.isError } : {}),
	};
}

/**
 * Manages the per-session Freehand workspace, append-only transcript.jsonl log,
 * range-replacement replay, metadata sidecar, and automatic revert snapshot.
 */
export class TranscriptManager {
	public readonly sessionDir: string;
	public readonly transcriptPath: string;
	public readonly stateDir: string;
	public readonly metaPath: string;
	public readonly sidecarPath: string;
	public readonly lastGoodPath: string;
	public readonly editsLogPath: string;

	public meta: FreehandMeta;

	private cwd: string;
	private imageMaxBytes: number;
	private records: TranscriptLogRecord[] = [];
	private sidecars = new Map<number, StoredSidecar>();
	private absorbedKeys = new Set<string>();
	private sourceFirstKey: string | null = null;
	private savedSize = 0;
	private savedPrefixSha = sha256("");
	private savedRecordCount = 0;
	private pendingNotes: string[] = [];

	constructor(options: {
		sessionDir: string;
		sessionId: string;
		cwd: string;
		contextWindow?: number | null;
		imageMaxBytes?: number;
	}) {
		this.sessionDir = options.sessionDir;
		this.transcriptPath = join(this.sessionDir, "transcript.jsonl");
		this.stateDir = join(this.sessionDir, ".state");
		this.metaPath = join(this.stateDir, "meta.json");
		this.sidecarPath = join(this.stateDir, "meta-by-id.json");
		this.lastGoodPath = join(this.stateDir, "transcript.last_good.json");
		this.editsLogPath = join(this.stateDir, "edits.jsonl");
		this.cwd = options.cwd;
		this.imageMaxBytes = options.imageMaxBytes ?? 4_000_000;
		this.meta = createInitialMeta(options.sessionId, options.contextWindow ?? null);

		mkdirSync(this.stateDir, { recursive: true });
	}

	/** Update runtime image size limit or working directory if settings change. */
	public configure(options: { cwd?: string; imageMaxBytes?: number; contextWindow?: number | null }): void {
		if (options.cwd) this.cwd = options.cwd;
		if (options.imageMaxBytes !== undefined) this.imageMaxBytes = options.imageMaxBytes;
		if (options.contextWindow !== undefined && options.contextWindow !== null && options.contextWindow > 0) {
			this.meta.contextWindow = options.contextWindow;
		}
	}

	/** Queue a terse [harness] note to be appended on the next flush. */
	public queueNote(note: string): void {
		if (note.trim().length > 0) {
			this.pendingNotes.push(note);
		}
	}

	/** Load previously persisted session state from disk if this session is being resumed. */
	public loadExistingState(activeModel?: Model<any>): boolean {
		if (!existsSync(this.metaPath)) return false;
		try {
			const parsedMeta = JSON.parse(readFileSync(this.metaPath, "utf8")) as Partial<FreehandMeta>;
			this.meta = { ...this.meta, ...parsedMeta };
		} catch {
			return false;
		}

		if (existsSync(this.sidecarPath)) {
			try {
				const store = JSON.parse(readFileSync(this.sidecarPath, "utf8")) as SidecarStoreFile;
				this.sidecars.clear();
				for (const [key, val] of Object.entries(store.sidecars ?? {})) {
					const num = Number(key);
					if (Number.isInteger(num)) this.sidecars.set(num, val);
				}
				this.absorbedKeys = new Set(store.absorbedKeys ?? []);
				this.sourceFirstKey = store.sourceFirstKey ?? null;
			} catch {
				// Sidecar can safely regenerate defaults if corrupted.
			}
		}

		if (existsSync(this.transcriptPath)) {
			const raw = readFileSync(this.transcriptPath);
			try {
				const parsed = this.parseTranscriptBuffer(raw);
				this.records = parsed;
				this.savedSize = raw.length;
				this.savedPrefixSha = sha256(raw);
				this.savedRecordCount = this.records.length;
				const maxId = this.records.reduce((acc, r) => Math.max(acc, r.id), -1);
				if (this.meta.nextEntryId <= maxId) {
					this.meta.nextEntryId = maxId + 1;
				}
				// Verify materialization works cleanly.
				this.materialize(this.records, activeModel);
				return true;
			} catch {
				// Fall back to last good snapshot if transcript.jsonl was left broken on disk.
				if (this.revertToLastGood("corrupted transcript.jsonl on resume", activeModel)) {
					return true;
				}
			}
		}

		return true;
	}

	/** Persist meta.json and sidecar metadata atomically. */
	public saveState(): void {
		atomicWriteText(this.metaPath, `${JSON.stringify(this.meta, null, 2)}\n`);
		const sidecarObj: Record<string, StoredSidecar> = {};
		for (const [id, meta] of this.sidecars.entries()) {
			sidecarObj[String(id)] = meta;
		}
		const store: SidecarStoreFile = {
			sidecars: sidecarObj,
			absorbedKeys: Array.from(this.absorbedKeys),
			sourceFirstKey: this.sourceFirstKey,
		};
		atomicWriteText(this.sidecarPath, `${JSON.stringify(store)}\n`);
	}

	/** Mark the current transcript as accepted by the API and update transcript.last_good.json. */
	public markAccepted(): void {
		this.meta.editedPending = false;
		const sidecarObj: Record<string, StoredSidecar> = {};
		for (const [id, meta] of this.sidecars.entries()) {
			sidecarObj[String(id)] = meta;
		}
		const snapshot: LastGoodSnapshot = {
			records: this.records,
			sidecars: sidecarObj,
			nextEntryId: this.meta.nextEntryId,
		};
		atomicWriteText(this.lastGoodPath, `${JSON.stringify(snapshot)}\n`);
	}

	/** Append one or more AgentMessages to transcript.jsonl incrementally (O(new lines)). */
	public appendMessages(messages: AgentMessage[], markAbsorbed = true): TranscriptMessageRecord[] {
		if (messages.length === 0) return [];

		const appended: TranscriptMessageRecord[] = [];
		const lines: string[] = [];

		for (const msg of messages) {
			if (markAbsorbed) {
				this.absorbedKeys.add(getMessageIdentityKey(msg));
			}
			const id = this.meta.nextEntryId++;
			const { record, sidecar } = decomposeMessage(id, msg);
			this.records.push(record);
			this.sidecars.set(id, sidecar);
			appended.push(record);
			lines.push(serializeLogRecord(record));
		}

		this.appendRawLinesToDisk(lines);
		this.savedRecordCount = this.records.length;
		return appended;
	}

	/** Flush all queued harness notes as a single compact user message line. */
	public flushNotes(): boolean {
		return this.flushNotesWithStatusLine(undefined);
	}

	/**
	 * Flush any queued harness notes together with an optional status meter line as ONE single
	 * JSONL entry, saving message-framing tokens and preventing consecutive harness user turns.
	 */
	public flushNotesWithStatusLine(statusLine?: string): boolean {
		const parts: string[] = [...this.pendingNotes];
		this.pendingNotes = [];
		if (statusLine && statusLine.trim().length > 0) {
			parts.push(statusLine);
		}
		if (parts.length === 0) return false;
		const msg: UserMessage = {
			role: "user",
			content: parts.join("\n"),
			timestamp: Date.now(),
		};
		this.appendMessages([msg], false);
		return true;
	}

	/** Append a one-line harness status meter entry to transcript.jsonl. */
	public appendStatusLine(line: string): void {
		this.flushNotesWithStatusLine(line);
	}

	/** Record an errored/aborted message key as absorbed without adding it into model context. */
	public markSourceMessageSkipped(message: AgentMessage): void {
		this.absorbedKeys.add(getMessageIdentityKey(message));
	}

	/**
	 * Synchronize with Pi's branch messages from the `context` event.
	 * Only genuinely new messages beyond the watermark are appended; branch rewinds (/tree or
	 * /compact) trigger a clean resync from sourceMessages.
	 */
	public syncWithSourceMessages(sourceMessages: AgentMessage[]): { resynced: boolean; added: number } {
		const firstKey = sourceMessages.length > 0 ? getMessageIdentityKey(sourceMessages[0]!) : null;
		const branchChanged =
			this.meta.sourceWatermark > sourceMessages.length ||
			(this.sourceFirstKey !== null && firstKey !== null && firstKey !== this.sourceFirstKey) ||
			(this.meta.sourceWatermark > 0 && sourceMessages.length === 0);

		if (branchChanged) {
			this.resetFromMessages(sourceMessages);
			return { resynced: true, added: sourceMessages.length };
		}

		if (this.sourceFirstKey === null && firstKey !== null) {
			this.sourceFirstKey = firstKey;
		}

		const delta: AgentMessage[] = [];
		for (let i = this.meta.sourceWatermark; i < sourceMessages.length; i++) {
			const msg = sourceMessages[i]!;
			const key = getMessageIdentityKey(msg);
			if (!this.absorbedKeys.has(key)) {
				delta.push(msg);
			}
		}

		if (delta.length > 0) {
			this.appendMessages(delta, true);
		}
		this.meta.sourceWatermark = sourceMessages.length;

		// Ensure transcript.jsonl exists on disk even for a brand-new empty session.
		if (!existsSync(this.transcriptPath)) {
			this.rewriteDiskFromRecords();
		}

		return { resynced: false, added: delta.length };
	}

	/** Replace the entire transcript with a fresh baseline from Pi's current branch messages. */
	public resetFromMessages(sourceMessages: AgentMessage[]): void {
		this.records = [];
		this.sidecars.clear();
		this.absorbedKeys.clear();
		this.pendingNotes = [];
		this.meta.nextEntryId = 0;
		this.meta.sourceWatermark = 0;
		this.meta.editedPending = false;
		this.meta.contextEstimate = null;
		this.meta.lastEditDeltaPercent = null;
		this.sourceFirstKey = sourceMessages.length > 0 ? getMessageIdentityKey(sourceMessages[0]!) : null;

		for (const msg of sourceMessages) {
			this.absorbedKeys.add(getMessageIdentityKey(msg));
			const id = this.meta.nextEntryId++;
			const { record, sidecar } = decomposeMessage(id, msg);
			this.records.push(record);
			this.sidecars.set(id, sidecar);
		}
		this.meta.sourceWatermark = sourceMessages.length;
		this.rewriteDiskFromRecords();
		this.markAccepted();
		this.saveState();
	}

	/**
	 * Detect external or model edits to transcript.jsonl and apply them safely.
	 *
	 * Fast path (O(appended bytes)): when the prefix [0..savedSize) is byte-identical, only the
	 * newly appended lines are parsed as range-replacement patches or new messages.
	 * Fallback path: when earlier lines were rewritten in place, the whole file is re-parsed and
	 * any mid-turn tail records produced since the last save are preserved.
	 */
	public detectAndApplyEdits(
		when: TranscriptEditEvent["when"],
		activeModel?: Model<any>,
	): EditCheckResult {
		if (!existsSync(this.transcriptPath)) {
			return { changed: false };
		}

		const fileBuf = readFileSync(this.transcriptPath);
		if (fileBuf.length === this.savedSize && sha256(fileBuf) === this.savedPrefixSha) {
			return { changed: false };
		}

		const bytesBefore = this.savedSize;
		const beforeActive = this.materialize(this.records, activeModel);
		const beforeMessages = beforeActive.map((e) => e.message);

		const isAppendOnly =
			fileBuf.length > this.savedSize &&
			sha256(fileBuf.subarray(0, this.savedSize)) === this.savedPrefixSha;

		if (isAppendOnly) {
			return this.applyAppendedEdits(fileBuf, when, beforeActive, beforeMessages, bytesBefore, activeModel);
		}

		return this.applyFullRewriteEdits(fileBuf, when, beforeActive, beforeMessages, bytesBefore, activeModel);
	}

	private applyAppendedEdits(
		fileBuf: Buffer,
		when: TranscriptEditEvent["when"],
		beforeActive: ActiveEntry[],
		beforeMessages: AgentMessage[],
		bytesBefore: number,
		activeModel?: Model<any>,
	): EditCheckResult {
		const appendedText = fileBuf.subarray(this.savedSize).toString("utf8");
		const rawLines = appendedText
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter((l) => l.length > 0);

		if (rawLines.length === 0) {
			// Whitespace/newline-only append: advance watermark cleanly without treating as an edit.
			this.savedSize = fileBuf.length;
			this.savedPrefixSha = sha256(fileBuf);
			return { changed: false };
		}

		// Split records at savedRecordCount so mid-turn assistant+toolResult items remain after applied patches.
		const baseRecords = this.records.slice(0, this.savedRecordCount);
		const tailRecords = this.records.slice(this.savedRecordCount);

		const parsedAppends: TranscriptLogRecord[] = [];
		const patchIds: number[] = [];
		const ranges: Array<[number, number]> = [];
		let tempNextId = Math.max(
			this.meta.nextEntryId,
			this.records.reduce((acc, r) => Math.max(acc, r.id), -1) + 1,
		);

		try {
			for (let idx = 0; idx < rawLines.length; idx++) {
				const line = rawLines[idx]!;
				let parsedObj: unknown;
				try {
					parsedObj = JSON.parse(line);
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					throw new Error(`appended line ${idx + 1} is not valid JSON (${msg})`);
				}
				const record = parseRawObject(parsedObj, tempNextId);
				// Always assign a fresh sequential ID if the model omitted one or reused an existing ID.
				const idUsed = this.records.some((r) => r.id === record.id) || parsedAppends.some((r) => r.id === record.id);
				if (idUsed || record.id < tempNextId) {
					record.id = tempNextId;
				}
				tempNextId = Math.max(tempNextId, record.id + 1);
				if (record.kind === "patch") {
					patchIds.push(record.id);
					ranges.push([record.start, record.end]);
				}
				parsedAppends.push(record);
			}

			// Validate that every patch matches at least one active entry and that materialization succeeds.
			const candidateRecords = [...baseRecords, ...parsedAppends, ...tailRecords];
			const afterActive = this.materialize(candidateRecords, activeModel, { strictPatchRanges: true });
			const pairingErr = validateToolPairing(afterActive);
			if (pairingErr) {
				throw new Error(pairingErr);
			}

			// Commit the valid append!
			this.records = candidateRecords;
			this.meta.nextEntryId = tempNextId;
			this.meta.editedPending = true;
			this.meta.transcriptEdits += 1;

			// Stamp canonical IDs onto ONLY the newly appended tail while keeping the [0..savedSize)
			// prefix completely untouched on disk (O(appended bytes), zero full-file rewrites).
			const stampedLines = [...parsedAppends, ...tailRecords].map(serializeLogRecord);
			truncateSync(this.transcriptPath, this.savedSize);
			this.appendRawLinesToDisk(stampedLines);
			this.savedRecordCount = this.records.length;

			return this.finalizeEditMetrics({
				when,
				mode: "append",
				patchIds,
				ranges,
				beforeActive,
				beforeMessages,
				afterActive,
				bytesBefore,
				bytesAfter: this.savedSize,
				tailPreserved: tailRecords.length,
			});
		} catch (err) {
			// Truncate only the rejected appended tail so the valid prefix remains untouched on disk.
			const reason = err instanceof Error ? err.message : String(err);
			try {
				truncateSync(this.transcriptPath, this.savedSize);
			} catch {
				this.rewriteDiskFromRecords();
			}
			const errorNote = `[harness] ignored invalid append to transcript.jsonl (${reason}); previous transcript kept.`;
			this.queueNote(errorNote);
			return { changed: false, errorNote };
		}
	}

	private applyFullRewriteEdits(
		fileBuf: Buffer,
		when: TranscriptEditEvent["when"],
		beforeActive: ActiveEntry[],
		beforeMessages: AgentMessage[],
		bytesBefore: number,
		activeModel?: Model<any>,
	): EditCheckResult {
		const tailRecords = this.records.slice(this.savedRecordCount);
		try {
			const parsedBase = this.parseTranscriptBuffer(fileBuf);
			let nextId = Math.max(
				this.meta.nextEntryId,
				parsedBase.reduce((acc, r) => Math.max(acc, r.id), -1) + 1,
			);
			const remappedTail = tailRecords.map((r) => {
				const oldId = r.id;
				const newId = nextId++;
				const sidecar = this.sidecars.get(oldId);
				if (sidecar && newId !== oldId) {
					this.sidecars.set(newId, sidecar);
				}
				return { ...r, id: newId };
			});

			const candidateRecords = [...parsedBase, ...remappedTail];
			const afterActive = this.materialize(candidateRecords, activeModel, { strictPatchRanges: true });
			const pairingErr = validateToolPairing(afterActive);
			if (pairingErr) {
				throw new Error(pairingErr);
			}

			this.records = candidateRecords;
			this.meta.nextEntryId = nextId;
			this.meta.editedPending = true;
			this.meta.transcriptEdits += 1;

			if (remappedTail.length > 0) {
				this.rewriteDiskFromRecords();
			} else {
				this.savedSize = fileBuf.length;
				this.savedPrefixSha = sha256(fileBuf);
				this.savedRecordCount = this.records.length;
			}

			const patchRecords = parsedBase.filter((r): r is TranscriptPatchRecord => r.kind === "patch");
			return this.finalizeEditMetrics({
				when,
				mode: "rewrite",
				patchIds: patchRecords.map((p) => p.id),
				ranges: patchRecords.map((p) => [p.start, p.end]),
				beforeActive,
				beforeMessages,
				afterActive,
				bytesBefore,
				bytesAfter: this.savedSize,
				tailPreserved: remappedTail.length,
			});
		} catch (err) {
			const reason = err instanceof Error ? err.message : String(err);
			// Restore the previous clean file so subsequent appends start from a valid state.
			this.rewriteDiskFromRecords();
			const errorNote = `[harness] transcript.jsonl edit could not be loaded (${reason}); previous transcript kept.`;
			this.queueNote(errorNote);
			return { changed: false, errorNote };
		}
	}

	private finalizeEditMetrics(params: {
		when: TranscriptEditEvent["when"];
		mode: "append" | "rewrite";
		patchIds: number[];
		ranges: Array<[number, number]>;
		beforeActive: ActiveEntry[];
		beforeMessages: AgentMessage[];
		afterActive: ActiveEntry[];
		bytesBefore: number;
		bytesAfter: number;
		tailPreserved: number;
	}): EditCheckResult {
		const afterMessages = params.afterActive.map((e) => e.message);
		const tokensBefore = this.meta.contextEstimate ?? (this.meta.lastContextTokens || null);
		const { estimate: tokensAfterEst, imagesBefore, imagesAfter } = estimateTokensAfterEdit(
			tokensBefore ?? 0,
			params.beforeMessages,
			afterMessages,
		);
		this.meta.contextEstimate = tokensAfterEst;
		if (tokensBefore && tokensAfterEst !== null && tokensBefore > 0) {
			this.meta.lastEditDeltaPercent = Math.round(((tokensAfterEst - tokensBefore) / tokensBefore) * 100);
		} else {
			this.meta.lastEditDeltaPercent = null;
		}

		const viewed = params.when === "between-turns" ? null : detectViewedImages(params.beforeMessages, afterMessages);

		const editEvent: TranscriptEditEvent = {
			when: params.when,
			mode: params.mode,
			patchIds: params.patchIds,
			ranges: params.ranges,
			itemsBefore: params.beforeActive.length,
			itemsAfter: params.afterActive.length,
			bytesBefore: params.bytesBefore,
			bytesAfter: params.bytesAfter,
			tokensBefore,
			tokensAfterEst,
			imagesBefore,
			imagesAfter,
			viewedImages: viewed,
			tailPreserved: params.tailPreserved,
			timestamp: Date.now(),
		};

		try {
			appendFileSync(this.editsLogPath, `${JSON.stringify(editEvent)}\n`, "utf8");
		} catch {
			// Best-effort audit logging.
		}

		const rangeDesc =
			params.ranges.length > 0
				? ` patch #${params.patchIds.join(",#")} replaces ${params.ranges.map(([s, e]) => `[${s},${e}]`).join(",")}`
				: "";
		const tailDesc = params.tailPreserved > 0 ? `; kept ${params.tailPreserved} current-turn item(s)` : "";
		const tokDesc =
			tokensBefore && tokensAfterEst !== null
				? `, ~${tokensBefore.toLocaleString("en-US")} -> ~${tokensAfterEst.toLocaleString("en-US")} tok`
				: "";
		const note = `[harness] applied transcript edit (${params.mode}${rangeDesc}: ${params.beforeActive.length} -> ${params.afterActive.length} items${tokDesc}${tailDesc}).`;
		this.queueNote(note);

		return { changed: true, applied: editEvent, note };
	}

	/** Restore the transcript from .state/transcript.last_good.json. */
	public revertToLastGood(reason: string, activeModel?: Model<any>): TranscriptRevertEvent | null {
		if (!existsSync(this.lastGoodPath)) return null;
		try {
			const snap = JSON.parse(readFileSync(this.lastGoodPath, "utf8")) as LastGoodSnapshot;
			this.records = snap.records;
			this.sidecars.clear();
			for (const [k, v] of Object.entries(snap.sidecars ?? {})) {
				const num = Number(k);
				if (Number.isInteger(num)) this.sidecars.set(num, v);
			}
			this.meta.nextEntryId = snap.nextEntryId;
			this.meta.editedPending = false;
			this.meta.contextEstimate = null;
			this.meta.lastEditDeltaPercent = null;
			this.meta.transcriptReverts += 1;

			this.rewriteDiskFromRecords();
			const active = this.materialize(this.records, activeModel);
			this.queueNote(
				`[harness] restored last accepted transcript (${active.length} items) after error: ${reason.slice(0, 600)}`,
			);
			this.saveState();
			return {
				reason,
				itemsRestored: active.length,
				timestamp: Date.now(),
			};
		} catch {
			return null;
		}
	}

	/** Return the active context entries (with all range-replacement patches resolved). */
	public getActiveEntries(activeModel?: Model<any>): ActiveEntry[] {
		return this.materialize(this.records, activeModel);
	}

	/**
	 * Return the provider-ready AgentMessage[] list representing the current active context.
	 * Consecutive plain user messages (e.g. a trailing harness meter line before the next user
	 * prompt) are coalesced into a single user message for strict role-alternation providers
	 * such as Anthropic and DeepSeek Reasoner, without mutating earlier cached prefixes.
	 */
	public getActiveMessages(activeModel?: Model<any>): AgentMessage[] {
		const raw = this.materialize(this.records, activeModel).map((entry) => structuredClone(entry.message));
		return coalesceConsecutiveUserMessages(raw);
	}

	/** Return total number of raw lines currently recorded in transcript.jsonl. */
	public getLogRecordCount(): number {
		return this.records.length;
	}

	/** Return exact byte size of transcript.jsonl as last synced. */
	public getSavedBytes(): number {
		return this.savedSize;
	}

	/** Parse a full transcript buffer accepting either JSONL or legacy JSON { items: [...] } / [...]. */
	private parseTranscriptBuffer(buf: Buffer): TranscriptLogRecord[] {
		const text = buf.toString("utf8").trim();
		if (text.length === 0) return [];

		// Support legacy full-JSON format ({ "items": [...] } or [...]) if a model writes it.
		if (text.startsWith("[") || (text.startsWith("{") && text.includes("\n"))) {
			try {
				const whole = JSON.parse(text) as unknown;
				if (Array.isArray(whole)) {
					return whole.map((item, idx) => parseRawObject(item, idx));
				}
				if (whole && typeof whole === "object" && Array.isArray((whole as { items?: unknown }).items)) {
					return ((whole as { items: unknown[] }).items).map((item, idx) => parseRawObject(item, idx));
				}
			} catch {
				// Not a single multi-line JSON document; fall through to JSONL line parsing.
			}
		}

		const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
		const records: TranscriptLogRecord[] = [];
		for (let i = 0; i < lines.length; i++) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(lines[i]!);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				throw new Error(`line ${i + 1} is not valid JSON (${msg})`);
			}
			records.push(parseRawObject(parsed, i));
		}
		return records;
	}

	/** Replay log records (messages + range-replacement patches) into the active entry list. */
	private materialize(
		records: TranscriptLogRecord[],
		activeModel?: Model<any>,
		options?: { strictPatchRanges?: boolean },
	): ActiveEntry[] {
		const active: ActiveEntry[] = [];

		for (const rec of records) {
			if (rec.kind === "message") {
				const sidecar = this.sidecars.get(rec.id);
				const message = rehydrateMessage(rec, sidecar, activeModel, this.cwd, this.imageMaxBytes);
				active.push({ id: rec.id, record: rec, message });
				continue;
			}

			// Apply range replacement patch [start, end] inclusive against currently active entry IDs.
			const matchedIndices: number[] = [];
			for (let i = 0; i < active.length; i++) {
				const entryId = active[i]!.id;
				if (entryId >= rec.start && entryId <= rec.end) {
					matchedIndices.push(i);
				}
			}

			if (matchedIndices.length === 0) {
				if (options?.strictPatchRanges) {
					throw new Error(`replaces [${rec.start},${rec.end}] matched no active entries`);
				}
				continue;
			}

			const firstIndex = matchedIndices[0]!;
			const singleTarget = matchedIndices.length === 1 ? active[firstIndex]! : null;

			const inserted: ActiveEntry[] = rec.replacements.map((rep) => {
				// Smart single-entry shorthand: omitting role on [id, id] preserves toolResult pairing.
				let role = rep.role;
				let toolCallId = rep.toolCallId;
				let toolName = rep.toolName;
				let isError = rep.isError;
				if (!role && singleTarget && singleTarget.record.role === "toolResult") {
					role = "toolResult";
					toolCallId = toolCallId ?? singleTarget.record.toolCallId;
					toolName = toolName ?? singleTarget.record.toolName;
					isError = isError ?? singleTarget.record.isError;
				}
				const msgRecord: TranscriptMessageRecord = {
					kind: "message",
					id: rec.id,
					role: role ?? "user",
					content: rep.content,
					...(toolCallId !== undefined ? { toolCallId } : {}),
					...(toolName !== undefined ? { toolName } : {}),
					...(isError !== undefined ? { isError } : {}),
				};
				const message = rehydrateMessage(msgRecord, undefined, activeModel, this.cwd, this.imageMaxBytes);
				return { id: rec.id, record: msgRecord, message };
			});

			// Rebuild active array with matched IDs removed and replacements spliced at firstIndex.
			const nextActive: ActiveEntry[] = [];
			let spliced = false;
			for (let i = 0; i < active.length; i++) {
				const entry = active[i]!;
				if (entry.id >= rec.start && entry.id <= rec.end) {
					if (!spliced) {
						nextActive.push(...inserted);
						spliced = true;
					}
					continue;
				}
				nextActive.push(entry);
			}
			active.length = 0;
			active.push(...nextActive);
		}

		return active;
	}

	private appendRawLinesToDisk(lines: string[]): void {
		if (lines.length === 0) return;
		const payload = `${lines.join("\n")}\n`;
		if (!existsSync(this.transcriptPath)) {
			writeFileSync(this.transcriptPath, payload, "utf8");
		} else {
			appendFileSync(this.transcriptPath, payload, "utf8");
		}
		const buf = readFileSync(this.transcriptPath);
		this.savedSize = buf.length;
		this.savedPrefixSha = sha256(buf);
	}

	private rewriteDiskFromRecords(): void {
		const content =
			this.records.length > 0 ? `${this.records.map(serializeLogRecord).join("\n")}\n` : "";
		atomicWriteText(this.transcriptPath, content);
		const buf = Buffer.from(content, "utf8");
		this.savedSize = buf.length;
		this.savedPrefixSha = sha256(buf);
		this.savedRecordCount = this.records.length;
	}
}
