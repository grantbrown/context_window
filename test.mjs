/**
 * Smoke tests for the context window extension.
 *
 * Run with: node test.mjs
 *
 * The extension imports `typebox` and is written in TypeScript, both of which
 * are provided by the pi runtime (via jiti). These tests resolve pi's managed
 * install directory to reuse that toolchain, then exercise the extension with
 * a mock ExtensionAPI. No pi session or model calls are involved.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

function findPiNodeModules() {
	const roots = [];
	if (process.env.PI_MANAGED_INSTALL_ROOT) {
		roots.push(join(process.env.PI_MANAGED_INSTALL_ROOT, "releases"));
	}
	roots.push(join(homedir(), ".pi", "agent", "install", "releases"));

	for (const releasesDir of roots) {
		if (!existsSync(releasesDir)) {
			continue;
		}
		const versionFile = join(dirname(releasesDir), "current-version");
		if (!existsSync(versionFile)) {
			continue;
		}
		const version = readFileSync(versionFile, "utf8").trim();
		const nodeModules = join(releasesDir, version, "node_modules");
		if (existsSync(join(nodeModules, "jiti")) && existsSync(join(nodeModules, "typebox"))) {
			return nodeModules;
		}
	}
	throw new Error(
		"Could not locate pi's managed install (jiti/typebox). Set PI_MANAGED_INSTALL_ROOT or install pi.",
	);
}

const nodeModules = findPiNodeModules();
const { createJiti } = await import(pathToFileURL(join(nodeModules, "jiti", "lib", "jiti.mjs")).href);

const jiti = createJiti(import.meta.url, {
	alias: { typebox: join(nodeModules, "typebox", "build", "index.mjs") },
});

function makeMockPi() {
	const handlers = {};
	const tools = {};
	const commands = {};
	return {
		handlers,
		tools,
		commands,
		api: {
			on(event, handler) {
				handlers[event] = handler;
				return () => {};
			},
			registerTool(def) {
				tools[def.name] = def;
			},
			registerCommand(name, opts) {
				commands[name] = opts;
			},
		},
	};
}

function makeCtx(overrides = {}) {
	return {
		hasUI: true,
		ui: {
			notifications: [],
			notify(message, type) {
				this.notifications.push({ message, type });
			},
		},
		getContextUsage: () => ({ tokens: 80_000, contextWindow: 100_000, percent: 80 }),
		...overrides,
	};
}

async function loadExtension(env = {}) {
	const previous = process.env.CONTEXT_WINDOW_CONFIG;
	if (env.CONTEXT_WINDOW_CONFIG === undefined) {
		delete process.env.CONTEXT_WINDOW_CONFIG;
	} else {
		process.env.CONTEXT_WINDOW_CONFIG = env.CONTEXT_WINDOW_CONFIG;
	}
	try {
		// Fresh jiti instance per load so module-level config path is recomputed.
		const fresh = createJiti(import.meta.url, {
			moduleCache: false,
			alias: { typebox: join(nodeModules, "typebox", "build", "index.mjs") },
		});
		const mod = await fresh.import(join(here, "index.ts"));
		const mock = makeMockPi();
		mod.default(mock.api);
		return mock;
	} finally {
		if (previous === undefined) {
			delete process.env.CONTEXT_WINDOW_CONFIG;
		} else {
			process.env.CONTEXT_WINDOW_CONFIG = previous;
		}
	}
}

// --- Registration ---
{
	const { handlers, tools, commands } = await loadExtension();
	assert.deepEqual(Object.keys(handlers).sort(), ["before_agent_start", "session_start", "turn_end"]);
	assert.ok(tools.context_window, "context_window tool is registered");
	assert.ok(commands["context-window"], "/context-window command is registered");
	console.log("ok - registration");
}

// --- Tool output ---
{
	const { tools } = await loadExtension();
	const ctx = makeCtx();
	const result = await tools.context_window.execute("id1", {}, undefined, undefined, ctx);
	const text = result.content[0].text;
	assert.match(text, /80,000 \/ 100,000 tokens \(80\.0%\)/);
	assert.match(text, /Remaining: 20,000 tokens/);
	assert.match(text, /70% \(reached\), 85% \(pending\), 95% \(pending\)/);
	console.log("ok - tool output");
}

// --- Threshold firing, dedup, and re-arm ---
{
	const { handlers } = await loadExtension();
	const ctx = makeCtx();

	const first = await handlers.before_agent_start({}, ctx);
	assert.ok(first?.message, "70% threshold fires at 80% usage");
	assert.equal(first.message.customType, "context-window-reminder");
	assert.match(first.message.content, /80\.0%/);

	const second = await handlers.turn_end({ entries: [] }, ctx);
	assert.equal(second, undefined, "threshold does not re-fire while already triggered");

	handlers.session_start({}, ctx);
	const third = await handlers.before_agent_start({}, ctx);
	assert.ok(third?.message, "thresholds re-arm after session_start");
	console.log("ok - threshold lifecycle");
}

// --- Re-arm when usage drops below a threshold (e.g. after compaction) ---
{
	const { handlers } = await loadExtension();
	const ctx = makeCtx();
	assert.ok(await handlers.before_agent_start({}, ctx));

	const compacted = makeCtx({ getContextUsage: () => ({ tokens: 10_000, contextWindow: 100_000, percent: 10 }) });
	assert.equal(await handlers.turn_end({ entries: [] }, compacted), undefined);

	const grown = makeCtx({ getContextUsage: () => ({ tokens: 75_000, contextWindow: 100_000, percent: 75 }) });
	// Same extension instance: re-armed thresholds must fire again.
	assert.ok(await handlers.before_agent_start({}, grown), "threshold fires again after usage drops and regrows");
	console.log("ok - re-arm on drop");
}

// --- Missing usage info ---
{
	const { tools } = await loadExtension();
	const ctx = makeCtx({ getContextUsage: () => undefined });
	const result = await tools.context_window.execute("id2", {}, undefined, undefined, ctx);
	assert.match(result.content[0].text, /Context usage is unavailable/);
	console.log("ok - missing usage");
}

// --- Bad config path: reminders suppressed, error surfaced in tool output ---
{
	const { handlers, tools } = await loadExtension({ CONTEXT_WINDOW_CONFIG: "/nonexistent/pi-test-config.json" });
	const ctx = makeCtx();
	assert.equal(await handlers.before_agent_start({}, ctx), undefined, "bad config suppresses reminders");
	const result = await tools.context_window.execute("id3", {}, undefined, undefined, ctx);
	assert.match(result.content[0].text, /Reminder configuration error/);
	console.log("ok - bad config handling");
}

// --- Placeholders render ---
{
	const { handlers } = await loadExtension({
		CONTEXT_WINDOW_CONFIG: join(here, "test-fixtures", "placeholders.json"),
	});
	const ctx = makeCtx();
	const result = await handlers.before_agent_start({}, ctx);
	assert.equal(
		result.message.content,
		"tokens=80,000 window=100,000 remaining=20,000 percent=80.0%",
	);
	console.log("ok - placeholder rendering");
}

console.log("\nAll tests passed.");
