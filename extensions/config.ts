/**
 * Settings resolution for pi-freehand.
 *
 * Follows Pi's configuration and trust boundary:
 * 1. Start from built-in Freehand defaults.
 * 2. Merge user-global settings from <agentDir>/settings.json["pi-freehand"].
 * 3. Merge project-local settings from <cwd>/<CONFIG_DIR_NAME>/settings.json["pi-freehand"]
 *    only when the project is trusted (ctx.isProjectTrusted()).
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutoCompactionMode, FreehandSettings } from "./types.ts";

export const SETTINGS_KEY = "pi-freehand";

export const DEFAULT_SETTINGS: Readonly<FreehandSettings> = Object.freeze({
	enabledByDefault: true,
	bashTimeoutSeconds: 120,
	imageMaxBytes: 4_000_000,
	statusLine: true,
	autoCompaction: "off",
	showWidget: true,
	includeProjectContext: false,
	extraTools: [],
});

/** Return the path to the global Pi settings.json file. */
export function getGlobalSettingsPath(agentDir = getAgentDir()): string {
	return join(agentDir, "settings.json");
}

/** Return the path to the project-local Pi settings.json file. */
export function getProjectSettingsPath(cwd: string, configDirName = CONFIG_DIR_NAME): string {
	return join(cwd, configDirName, "settings.json");
}

function readSettingsSection(filePath: string): Record<string, unknown> | null {
	if (!existsSync(filePath)) return null;
	try {
		const raw = readFileSync(filePath, "utf8");
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const section = (parsed as Record<string, unknown>)[SETTINGS_KEY];
		if (!section || typeof section !== "object" || Array.isArray(section)) return null;
		return section as Record<string, unknown>;
	} catch {
		return null;
	}
}

function isAutoCompactionMode(value: unknown): value is AutoCompactionMode {
	return value === "off" || value === "overflow" || value === "on";
}

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	const rounded = Math.round(value);
	if (rounded < min || rounded > max) return fallback;
	return rounded;
}

/** Apply a raw untrusted settings patch onto a base settings object with validation. */
export function mergeSettings(
	base: FreehandSettings,
	patch: Record<string, unknown> | null | undefined,
): FreehandSettings {
	if (!patch) return { ...base, extraTools: [...base.extraTools] };

	const next: FreehandSettings = { ...base, extraTools: [...base.extraTools] };

	if (typeof patch.enabledByDefault === "boolean") {
		next.enabledByDefault = patch.enabledByDefault;
	}
	if (patch.bashTimeoutSeconds !== undefined) {
		next.bashTimeoutSeconds = clampInteger(patch.bashTimeoutSeconds, 0, 86_400, next.bashTimeoutSeconds);
	}
	if (patch.imageMaxBytes !== undefined) {
		next.imageMaxBytes = clampInteger(patch.imageMaxBytes, 65_536, 50_000_000, next.imageMaxBytes);
	}
	if (typeof patch.statusLine === "boolean") {
		next.statusLine = patch.statusLine;
	}
	if (isAutoCompactionMode(patch.autoCompaction)) {
		next.autoCompaction = patch.autoCompaction;
	}
	if (typeof patch.showWidget === "boolean") {
		next.showWidget = patch.showWidget;
	}
	if (typeof patch.includeProjectContext === "boolean") {
		next.includeProjectContext = patch.includeProjectContext;
	}
	if (Array.isArray(patch.extraTools)) {
		const tools = patch.extraTools
			.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
			.map((t) => t.trim());
		next.extraTools = [...new Set(tools)];
	}

	return next;
}

/** Load merged Freehand settings from global and (when trusted) project-local settings.json files. */
export function loadFreehandSettings(options: {
	cwd: string;
	isProjectTrusted: boolean;
	agentDir?: string;
	configDirName?: string;
}): FreehandSettings {
	let resolved: FreehandSettings = { ...DEFAULT_SETTINGS, extraTools: [...DEFAULT_SETTINGS.extraTools] };

	const globalSection = readSettingsSection(getGlobalSettingsPath(options.agentDir));
	resolved = mergeSettings(resolved, globalSection);

	if (options.isProjectTrusted) {
		const projectSection = readSettingsSection(getProjectSettingsPath(options.cwd, options.configDirName));
		resolved = mergeSettings(resolved, projectSection);
	}

	return resolved;
}

/** Convenience wrapper to load settings from an ExtensionContext. */
export function loadFreehandSettingsFromContext(ctx: ExtensionContext): FreehandSettings {
	return loadFreehandSettings({
		cwd: ctx.cwd,
		isProjectTrusted: ctx.isProjectTrusted(),
	});
}
