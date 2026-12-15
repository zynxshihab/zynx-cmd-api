/**
 * ZYNXSYNC — Auto-load & Hot-Reload commands from ZYNX Command API without restart
 * @author ZYNX
 * @version 1.0.0
 * @category system
 */

const axios = require("axios");
const fs = require("fs-extra");
const path = require("path");

/* ================= CONFIG ================= */
const API_BASE_URL = (process.env.ZYNX_CMD_API_URL || "https://your-api-domain.com").replace(
	/\/+$/,
	""
);
const API_KEY = (process.env.ZYNX_CMD_API_KEY || "").trim();
const CMDS_DIR = path.join(__dirname);
const PROTECTED_CMDS = new Set(["zynxsync"]);

function getHeaders() {
	const headers = { "User-Agent": "ZYNX-GoatBot-Loader/1.0.0" };
	if (API_KEY) headers["x-api-key"] = API_KEY;
	return headers;
}

function registerCommandInGoatBot(cmdFilePath) {
	const resolved = require.resolve(cmdFilePath);
	delete require.cache[resolved];

	const cmdModule = require(cmdFilePath);
	if (!cmdModule || !cmdModule.config || !cmdModule.config.name) {
		throw new Error(`Invalid GoatBot command export in ${path.basename(cmdFilePath)}`);
	}

	const cmdName = String(cmdModule.config.name).toLowerCase();
	if (!global.GoatBot) global.GoatBot = {};
	if (!global.GoatBot.commands) global.GoatBot.commands = new Map();
	if (!global.GoatBot.aliases) global.GoatBot.aliases = new Map();

	// Remove old aliases pointing to this command name
	for (const [alias, targetName] of global.GoatBot.aliases.entries()) {
		if (String(targetName).toLowerCase() === cmdName) {
			global.GoatBot.aliases.delete(alias);
		}
	}

	global.GoatBot.commands.set(cmdName, cmdModule);

	const aliases = Array.isArray(cmdModule.config.aliases) ? cmdModule.config.aliases : [];
	for (const alias of aliases) {
		const cleanAlias = String(alias || "").trim().toLowerCase();
		if (cleanAlias) {
			global.GoatBot.aliases.set(cleanAlias, cmdName);
		}
	}

	return cmdName;
}

async function syncSingleCommand(targetName) {
	const cleanName = String(targetName || "").trim().toLowerCase();
	if (!cleanName) throw new Error("Command name is required");
	if (PROTECTED_CMDS.has(cleanName)) {
		throw new Error(`'${cleanName}' is protected from remote overwrite`);
	}

	const res = await axios.get(`${API_BASE_URL}/api/commands/${encodeURIComponent(cleanName)}`, {
		headers: getHeaders(),
		timeout: 20000
	});

	const cmdData = res.data?.command;
	if (!res.data?.success || !cmdData?.code) {
		throw new Error(res.data?.error || `Failed to fetch '${cleanName}'`);
	}

	const filePath = path.join(CMDS_DIR, `${cleanName}.js`);
	await fs.writeFile(filePath, cmdData.code, "utf8");
	return registerCommandInGoatBot(filePath);
}

async function syncAllCommands() {
	const res = await axios.get(`${API_BASE_URL}/api/bundle`, {
		headers: getHeaders(),
		timeout: 25000
	});

	const list = Array.isArray(res.data?.commands) ? res.data.commands : [];
	const loaded = [];
	const failed = [];

	for (const item of list) {
		const cmdName = String(item.name || "").trim().toLowerCase();
		if (!cmdName || PROTECTED_CMDS.has(cmdName)) continue;

		try {
			const filePath = path.join(CMDS_DIR, `${cmdName}.js`);
			await fs.writeFile(filePath, item.code, "utf8");
			registerCommandInGoatBot(filePath);
			loaded.push(cmdName);
		} catch (err) {
			failed.push({ name: cmdName, error: err?.message || "Load error" });
		}
	}

	return {
		author: res.data?.author || "ZYNX",
		loaded,
		failed
	};
}

module.exports = {
	config: {
		name: "zynxsync",
		aliases: ["cmdsync", "hotload"],
		version: "1.0.0",
		author: "ZYNX",
		hideAuthor: true,
		countDown: 3,
		role: 2,
		shortDescription: {
			en: "Sync & hot-reload commands from ZYNX Command API"
		},
		longDescription: {
			en: "Fetches commands from ZYNX Command API and loads/reloads them live without restarting the bot."
		},
		category: "system",
		guide: {
			en: "{pn} [all | list | <command_name>]"
		}
	},

	// Runs automatically when GoatBot boots up
	onLoad: async function () {
		try {
			const result = await syncAllCommands();
			console.log(
				`[ZYNXSYNC] Auto-loaded ${result.loaded.length} commands (Author: ${result.author})`
			);
		} catch (err) {
			console.warn("[ZYNXSYNC] Startup sync skipped/failed:", err?.message || err);
		}
	},

	onStart: async function ({ message, args, prefix }) {
		const pn = prefix || "!";
		const sub = String(args?.[0] || "all").trim().toLowerCase();

		try {
			if (sub === "list") {
				const res = await axios.get(`${API_BASE_URL}/api/commands`, {
					headers: getHeaders(),
					timeout: 15000
				});
				const cmds = Array.isArray(res.data?.commands) ? res.data.commands : [];
				if (cmds.length === 0) {
					return message.reply("ℹ️ API-তে কোনো কমান্ড পাওয়া যায়নি।");
				}
				const names = cmds.map((c) => `• ${c.name} (${c.validSyntax ? "OK" : "Syntax Err"})`).join("\n");
				return message.reply(
					`╭━━━━━━━━━━━━━━━━━━╮\n` +
					`   ✧ 𝐙𝐘𝐍𝐗 𝐀𝐏𝐈 𝐂𝐌𝐃𝐒 ✧\n` +
					`╰━━━━━━━━━━━━━━━━━━╯\n\n` +
					`${names}\n\n` +
					`Total: ${cmds.length} | Author: ${res.data?.author || "ZYNX"}`
				);
			}

			if (sub === "all") {
				await message.reply("⏳ ZYNX Command API থেকে সব কমান্ড সিঙ্ক ও লোড হচ্ছে...");
				const result = await syncAllCommands();
				let msg =
					`╭━━━━━━━━━━━━━━━━━━╮\n` +
					`   ✧ 𝐙𝐘𝐍𝐗 𝐒𝐘𝐍𝐂 𝐃𝐎𝐍𝐄 ✧\n` +
					`╰━━━━━━━━━━━━━━━━━━╯\n\n` +
					`✅ Loaded (${result.loaded.length}): ${result.loaded.join(", ") || "None"}\n` +
					`❌ Failed (${result.failed.length}): ${
						result.failed.map((f) => `${f.name} (${f.error})`).join(", ") || "None"
					}\n` +
					`✍️ Author: ${result.author}`;
				return message.reply(msg);
			}

			const loadedName = await syncSingleCommand(sub);
			return message.reply(`✅ Command '${loadedName}' successfully synced & hot-loaded (No restart needed)!`);
		} catch (err) {
			return message.reply(`❌ Sync failed: ${err?.message || err}`);
		}
	}
};
