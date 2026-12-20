import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { readFileSync } from "node:fs";

test("the manifest entry stays cold until a command or web_enable runs", async () => {
	const files = new Set();
	const root = new URL("../", import.meta.url);
	const hook = registerHooks({
		load(url, context, next) {
			if (!url.startsWith("node:")) files.add(url.slice(root.href.length));
			return next(url, context);
		},
	});
	try {
		const entry = JSON.parse(readFileSync(new URL("package.json", root))).pi.extensions[0];
		const { default: init } = await import(new URL(entry, root));
		const tools = new Map(), commands = new Map(), handlers = new Map();
		let active = ["read"];
		await init({
			on(name, fn) {
				if (!handlers.has(name)) handlers.set(name, new Set());
				handlers.get(name).add(fn);
				return () => handlers.get(name).delete(fn);
			},
			registerTool(tool) { tools.set(tool.name, tool); active.push(tool.name); },
			registerCommand(name, command) { commands.set(name, command); },
			registerShortcut() {},
			getAllTools: () => [...tools.values()],
			getActiveTools: () => [...active],
			setActiveTools(names) { active = names; },
		});
		const notices = [];
		const ctx = { hasUI: false, ui: { notify: message => notices.push(message) }, sessionManager: { getBranch: () => [] } };
		for (const fn of handlers.get("session_start")) await fn({}, ctx);
		assert.deepEqual([...tools.keys()], ["web_enable"]);
		assert.deepEqual([...files].sort(), ["bootstrap.ts", "entry-config.ts"]);
		assert.deepEqual(tools.get("web_enable").parameters, { type: "object", properties: {}, additionalProperties: false });
		await commands.get("search").handler("", ctx);
		assert.deepEqual(notices, ["No stored search results"]);
		assert.deepEqual(active, ["read", "web_enable"]);
		const result = await tools.get("web_enable").execute("enable", {}, undefined, undefined, ctx);
		assert.deepEqual(result.details.enabled, ["web_search", "source_check", "fetch_content", "get_search_content"]);
		assert.deepEqual(active, ["read", "web_enable", ...result.details.enabled]);
		assert.ok(files.has("runtime.ts"));
		for (const fn of handlers.get("session_shutdown")) await fn({}, ctx);
	} finally {
		hook.deregister();
	}
});
