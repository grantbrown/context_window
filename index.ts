/**
 * Context Window Extension
 *
 * Exposes the active model's context-window usage through:
 * - the `context_window` LLM-callable tool
 * - the `/context-window` command
 * - automatic reminder messages when configured thresholds are crossed
 *
 * Configuration lives in `config.json` next to this file by default, or at the
 * path in the `CONTEXT_WINDOW_CONFIG` environment variable.
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import type { ContextUsage, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

interface Threshold {
	percent: number;
	message: string;
}

interface Config {
	enabled: boolean;
	display: boolean;
	thresholds: Threshold[];
}

const REMINDER_CUSTOM_TYPE = "context-window-reminder";
const DEFAULT_CONFIG_PATH = join(dirname(fileURLToPath(import.meta.url)), "config.json");
const CONFIG_PATH = process.env.CONTEXT_WINDOW_CONFIG
	? resolve(process.cwd(), process.env.CONTEXT_WINDOW_CONFIG)
	: DEFAULT_CONFIG_PATH;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function loadConfig(): Config {
	const raw = readFileSync(CONFIG_PATH, "utf8");
	const parsed: unknown = JSON.parse(raw);
	if (!isRecord(parsed)) {
		throw new Error(`${CONFIG_PATH}: root must be a JSON object`);
	}

	const enabled = parsed.enabled ?? true;
	if (typeof enabled !== "boolean") {
		throw new Error(`${CONFIG_PATH}: "enabled" must be a boolean`);
	}

	const display = parsed.display ?? false;
	if (typeof display !== "boolean") {
		throw new Error(`${CONFIG_PATH}: "display" must be a boolean`);
	}

	const rawThresholds = parsed.thresholds ?? [];
	if (!Array.isArray(rawThresholds)) {
		throw new Error(`${CONFIG_PATH}: "thresholds" must be an array`);
	}

	const seenPercents = new Set<number>();
	const thresholds: Threshold[] = rawThresholds.map((entry, index) => {
		if (!isRecord(entry)) {
			throw new Error(`${CONFIG_PATH}: thresholds[${index}] must be an object`);
		}

		const percent = entry.percent;
		if (typeof percent !== "number" || !Number.isFinite(percent) || percent <= 0 || percent > 100) {
			throw new Error(`${CONFIG_PATH}: thresholds[${index}].percent must be a number greater than 0 and at most 100`);
		}
		if (seenPercents.has(percent)) {
			throw new Error(`${CONFIG_PATH}: duplicate threshold percent ${percent}`);
		}
		seenPercents.add(percent);

		const message = entry.message;
		if (typeof message !== "string" || message.trim().length === 0) {
			throw new Error(`${CONFIG_PATH}: thresholds[${index}].message must be a non-empty string`);
		}

		return { percent, message };
	});

	thresholds.sort((a, b) => a.percent - b.percent);
	return { enabled, display, thresholds };
}

function formatNumber(value: number): string {
	return value.toLocaleString("en-US");
}

function formatPercent(value: number | null): string {
	return value === null ? "unknown" : `${value.toFixed(1)}%`;
}

function renderMessage(template: string, usage: ContextUsage): string {
	const tokens = usage.tokens;
	const remaining = tokens === null ? null : Math.max(0, usage.contextWindow - tokens);
	const replacements: Record<string, string> = {
		tokens: tokens === null ? "unknown" : formatNumber(tokens),
		contextWindow: formatNumber(usage.contextWindow),
		remaining: remaining === null ? "unknown" : formatNumber(remaining),
		percent: formatPercent(usage.percent),
	};
	return template.replace(/\{(tokens|contextWindow|remaining|percent)\}/g, (_, key: string) => replacements[key] ?? "");
}

function formatUsage(usage: ContextUsage | undefined): string {
	if (!usage) {
		return "Context usage is unavailable for the active model.";
	}

	if (usage.tokens === null || usage.percent === null) {
		return [
			`Context usage is temporarily unknown (context window: ${formatNumber(usage.contextWindow)} tokens).`,
			"Tokens and percentage are recomputed after the next assistant response (for example, after compaction).",
		].join("\n");
	}

	const remaining = Math.max(0, usage.contextWindow - usage.tokens);
	const remainingPercent = Math.max(0, 100 - usage.percent);
	return [
		`Context usage: ${formatNumber(usage.tokens)} / ${formatNumber(usage.contextWindow)} tokens (${formatPercent(usage.percent)}).`,
		`Remaining: ${formatNumber(remaining)} tokens (${remainingPercent.toFixed(1)}%).`,
	].join("\n");
}

function formatThresholdStatus(
	usage: ContextUsage | undefined,
	config: Config | undefined,
	configError: string | undefined,
): string {
	if (configError) {
		return `Reminder configuration error: ${configError}`;
	}
	if (!config) {
		return "Reminder thresholds are unavailable.";
	}
	if (!config.enabled) {
		return "Automatic context reminders are disabled.";
	}
	if (config.thresholds.length === 0) {
		return "No reminder thresholds are configured.";
	}

	const percent = usage?.percent ?? null;
	const items = config.thresholds.map((threshold) => {
		const state = percent !== null && percent >= threshold.percent ? "reached" : "pending";
		return `${threshold.percent}% (${state})`;
	});
	return `Reminder thresholds: ${items.join(", ")}.`;
}

export default function contextWindowExtension(pi: ExtensionAPI) {
	let triggeredThresholds = new Set<number>();
	let lastConfigError: string | undefined;

	function resetState(): void {
		triggeredThresholds = new Set<number>();
		lastConfigError = undefined;
	}

	function reportConfigError(ctx: ExtensionContext, error: unknown): string {
		const message = error instanceof Error ? error.message : String(error);
		if (ctx.hasUI && message !== lastConfigError) {
			ctx.ui.notify(`Context window extension config error: ${message}`, "error");
		}
		lastConfigError = message;
		return message;
	}

	function maybeBuildReminder(ctx: ExtensionContext) {
		const usage = ctx.getContextUsage();
		if (!usage || usage.percent === null) {
			return undefined;
		}

		let config: Config;
		try {
			config = loadConfig();
		} catch (error) {
			reportConfigError(ctx, error);
			return undefined;
		}
		lastConfigError = undefined;

		if (!config.enabled || config.thresholds.length === 0) {
			return undefined;
		}

		// Re-arm thresholds once usage drops below them, e.g. after compaction.
		for (const percent of [...triggeredThresholds]) {
			const stillConfigured = config.thresholds.some((threshold) => threshold.percent === percent);
			if (!stillConfigured || usage.percent < percent) {
				triggeredThresholds.delete(percent);
			}
		}

		const newlyReached = config.thresholds.filter(
			(threshold) => usage.percent! >= threshold.percent && !triggeredThresholds.has(threshold.percent),
		);
		if (newlyReached.length === 0) {
			return undefined;
		}

		for (const threshold of newlyReached) {
			triggeredThresholds.add(threshold.percent);
		}

		// If usage jumped across multiple thresholds at once, only warn with the highest one.
		const threshold = newlyReached[newlyReached.length - 1]!;
		return {
			customType: REMINDER_CUSTOM_TYPE,
			content: renderMessage(threshold.message, usage),
			display: config.display,
			details: {
				thresholdPercent: threshold.percent,
				usage,
			},
		};
	}

	pi.on("session_start", () => {
		resetState();
	});

	// Catch thresholds already reached when a session starts/resumes.
	pi.on("before_agent_start", async (_event, ctx) => {
		const reminder = maybeBuildReminder(ctx);
		if (!reminder) {
			return undefined;
		}
		return { message: reminder };
	});

	// Catch thresholds crossed while a run is in progress. Boundary entries are
	// persisted and become part of the next LLM request in the same run or the next user turn.
	pi.on("turn_end", async (event, ctx) => {
		const reminder = maybeBuildReminder(ctx);
		if (!reminder) {
			return undefined;
		}
		return {
			entries: [
				...event.entries,
				{
					type: "custom_message" as const,
					...reminder,
				},
			],
		};
	});

	pi.registerTool({
		name: "context_window",
		label: "Context Window",
		description:
			"Report the active model's current context-window usage: tokens used, context window size, remaining tokens/percentage, and configured reminder thresholds.",
		promptSnippet: "Report current context-window token usage and configured reminder thresholds",
		promptGuidelines: [
			"Use context_window when you need to check how much context window remains or whether a context usage threshold has been reached.",
		],
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const usage = ctx.getContextUsage();
			let config: Config | undefined;
			let configError: string | undefined;
			try {
				config = loadConfig();
			} catch (error) {
				configError = error instanceof Error ? error.message : String(error);
			}

			const content = [formatUsage(usage), formatThresholdStatus(usage, config, configError)].join("\n");
			return {
				content: [{ type: "text", text: content }],
				details: {
					usage: usage ?? null,
					thresholds: config?.thresholds ?? null,
					configError: configError ?? null,
				},
			};
		},
	});

	pi.registerCommand("context-window", {
		description: "Show current context-window usage",
		handler: async (_args, ctx) => {
			const usage = ctx.getContextUsage();
			let config: Config | undefined;
			let configError: string | undefined;
			try {
				config = loadConfig();
			} catch (error) {
				configError = error instanceof Error ? error.message : String(error);
			}

			const message = [formatUsage(usage), formatThresholdStatus(usage, config, configError)].join("\n");
			ctx.ui.notify(message, usage?.tokens === null || !usage ? "warning" : "info");
		},
	});
}
