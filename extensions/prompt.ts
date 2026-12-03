/**
 * Minimalist Freehand runtime system prompt builder (~200 words).
 *
 * Closely follows Microsoft Research's Freehand prompt philosophy: purely descriptive of
 * the runtime loop, active tool(s), append-only JSONL context editing, and per-turn
 * cache-aware resource meter, with zero behavioral rules or workflow prescriptions.
 */

export interface BuildFreehandPromptOptions {
	/** Absolute path to the session's editable transcript.jsonl file. */
	transcriptPath: string;
	/** Active tool names (typically ["bash"]). */
	tools: string[];
	/** Whether Pi is running interactively (TUI or RPC) vs headless (print/JSON). */
	interactive: boolean;
	/** Optional trusted project context snippets (only included when includeProjectContext is true). */
	projectContextFiles?: Array<{ path: string; content: string }>;
}

const INTERACTIVE_NOTE =
	"This is an interactive session with a person. A reply without a tool call ends your turn and is shown to them; their next message continues the session.";

/**
 * Build a deterministic, compact (~200-word) Freehand runtime prompt.
 *
 * Determinism is critical: keeping the leading system prompt byte-identical across turns
 * preserves provider prompt caching across the entire session.
 */
export function buildFreehandPrompt(options: BuildFreehandPromptOptions): string {
	const toolList = options.tools.length > 0 ? options.tools : ["bash"];
	const toolHeader = toolList.length === 1 ? `Tool: ${toolList[0]}.` : `Tools: ${toolList.join(", ")}.`;

	const paragraphs = [
		"You are a coding agent. You run inside a minimal framework: one loop that sends this conversation to you, executes the tools you call, and appends their results. Nothing else is decided for you. How you approach the task, how you use your context, and so on are all yours to manage. We do not restrict how you complete the task; your goal is to complete it as efficiently and accurately as possible, giving it your best effort.",
		toolHeader,
		`Your editable context log is ${options.transcriptPath} (JSONL, one JSON object with an integer "id" per line, appended after every turn). To remove, shorten, or summarize earlier entries without rewriting the file, append one JSON line: {"replaces":[start_id,end_id],"role":"user","content":"..."} (omit "content" to drop them; for a single toolResult [id,id], omitting "role" keeps its tool pairing). To view an image, append {"role":"user","content":[{"type":"image","path":"/path/to/image.png"}]} (or base64 {"type":"image","mimeType":"image/png","data":"..."}). If the file changes, your edited view is sent on the next turn.`,
		"After each turn the framework appends one meter line with turn number, context size (split into cache_read, cache_write, and uncached tokens), cumulative tokens, cost, and elapsed time. When the task is done, reply without calling a tool: that reply ends the task, so say what was produced and where.",
	];

	if (options.interactive) {
		paragraphs.push(INTERACTIVE_NOTE);
	}

	if (options.projectContextFiles && options.projectContextFiles.length > 0) {
		const renderedFiles = options.projectContextFiles
			.map((file) => `## ${file.path}\n\n${file.content.trim()}`)
			.join("\n\n");
		paragraphs.push(`# Project Context\n\n${renderedFiles}`);
	}

	return paragraphs.join("\n\n");
}
