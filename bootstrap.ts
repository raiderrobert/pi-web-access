import { readFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WebSearchConfig } from "./web-config.ts";
import { activationTools, getWebSearchConfigPath, registerInteractions, registerLoader, resolveToolNames } from "./entry-config.ts";

function settings(): WebSearchConfig {
	try {
		return JSON.parse(readFileSync(getWebSearchConfigPath(), "utf8")) ?? {};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("[pi-web-access]", error);
		return {};
	}
}

export default async function bootstrap(pi: ExtensionAPI) {
	const config = settings();
	if (!["auto", "dynamic"].includes(String(config.toolActivation ?? "auto")) || (config.toolExposure ?? "direct") !== "direct") {
		const { registerExtension } = await import("./index.ts");
		const extension = registerExtension(pi);
		if (config.toolActivation === "eager") await extension.activate();
		return;
	}

	const tools = activationTools(config, resolveToolNames(config));
	let session: ExtensionContext | undefined;
	let loading: Promise<ReturnType<typeof import("./index.ts").registerExtension>> | undefined;

	function load() {
		return loading ??= import("./index.ts").then(({ registerExtension }) => {
			const active = [...pi.getActiveTools()];
			const extension = registerExtension(pi, { config, session });
			session = undefined;
			pi.setActiveTools(active);
			return extension;
		});
	}

	async function start(ctx: ExtensionContext) {
		if (loading) return;
		session = ctx;
		if (!tools.length || !ctx.sessionManager?.getBranch || ctx.sessionManager.getLeafId?.() === null) return;
		const names = new Set(tools.map(tool => tool.name));
		const selected = new Set<string>();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "message" || entry.message.role !== "system") continue;
			for (const tool of entry.message.toolsRemoved ?? []) selected.delete(tool.name);
			for (const tool of entry.message.toolsAdded ?? []) if (names.has(tool.name)) selected.add(tool.name);
		}
		if (selected.size) (await load()).activation?.restore(ctx);
	}

	pi.on("session_start", (_event, ctx) => start(ctx));
	pi.on("session_tree", (_event, ctx) => start(ctx));
	pi.on("session_shutdown", () => { session = undefined; });

	if (tools.length) registerLoader(pi, tools, async () => {
		const { activation } = await load();
		if (!activation) throw new Error("Web tool activation requires Pi 0.86.0 or newer.");
		return activation.execute();
	});
	registerInteractions(pi, config, async () => (await load()).activate());
}
