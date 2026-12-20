import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

test("idle sessions defer the runtime and Pi barrels until web_enable", async () => {
	const loaded = new Set();
	const hook = registerHooks({
		resolve(specifier, context, next) {
			if (specifier.startsWith("@earendil-works/")) loaded.add(specifier);
			return next(specifier, context);
		},
		load(url, context, next) {
			if (url.startsWith(new URL("../", import.meta.url).href)) loaded.add(url.split("/").pop());
			return next(url, context);
		},
	});
	try {
		const { default: initialize } = await import("../index.ts");
		const tools = new Map();
		const starts = new Set();
		const commands = new Map();
		let active = [];
		initialize({
			registerTool(tool) { tools.set(tool.name, tool); active.push(tool.name); },
			registerCommand(name, command) { commands.set(name, command); },
			registerShortcut() {},
			on(name, fn) {
				if (name === "session_start") starts.add(fn);
				return () => starts.delete(fn);
			},
			getAllTools: () => [...tools.values()],
			getActiveTools: () => active,
			setActiveTools(names) { active = names; },
		});
		const choices = [];
		const data = { id: "stored", type: "search", timestamp: Date.now(), queries: [{ query: "before reload" }] };
		const ctx = {
			hasUI: false,
			sessionManager: { getBranch: () => [{ type: "custom", customType: "web-search-results", data }] },
			ui: { select: async (_title, items) => { choices.push(...items); } },
		};
		for (const start of starts) await start({}, ctx);
		const heavy = ["runtime.ts", "renderers.ts", "gemini-search.ts", "brave.ts", "openai-search.ts", "custom-search.ts", "storage.ts", "activity.ts", "github-extract.ts", "page-query.ts", "summary-review.ts", "curator-server.ts", "extract.ts", "pdf-extract.ts", "youtube-extract.ts", "web-tool-core.ts"];
		assert.deepEqual(heavy.filter(name => loaded.has(name)), []);
		assert.deepEqual([...loaded].filter(name => name.startsWith("@earendil-works/")), []);
		const result = await tools.get("web_enable").execute("enable", {}, undefined, undefined, ctx);
		assert.ok(result.details.enabled.includes("web_search"));
		await commands.get("search").handler("", ctx);
		assert.match(choices[0], /before reload/);
		for (const name of ["gemini-search.ts", "storage.ts", "web-tool-core.ts"]) assert.ok(loaded.has(name), name);
	} finally {
		hook.deregister();
	}
});
