#!/usr/bin/env node
/**
 * register-commands.mjs — One-time registration of Discord commands.
 *
 * Discord won't show your /capture command or the right-click "Capture to
 * Open Brain" entry until you've registered them via the API. Run this
 * locally once after creating the Discord application:
 *
 *   DISCORD_APPLICATION_ID=... DISCORD_BOT_TOKEN=... node register-commands.mjs
 *
 * Optional: pass DISCORD_GUILD_ID to register against a single server (commands
 * appear instantly, useful for testing). Without it, commands register
 * globally and can take up to an hour to propagate.
 *
 * Requires Node 18+ (uses built-in fetch).
 */

const APPLICATION_ID = process.env.DISCORD_APPLICATION_ID;
const BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;
const GUILD_ID = process.env.DISCORD_GUILD_ID;

if (!APPLICATION_ID || !BOT_TOKEN) {
  console.error(
    "Missing env. Required: DISCORD_APPLICATION_ID, DISCORD_BOT_TOKEN.",
  );
  console.error("Optional: DISCORD_GUILD_ID (for instant per-server registration).");
  process.exit(1);
}

const commands = [
  {
    name: "capture",
    description: "Capture a thought into your Open Brain.",
    type: 1, // CHAT_INPUT
    options: [
      {
        name: "text",
        description: "What you want to remember.",
        type: 3, // STRING
        required: true,
      },
    ],
  },
  {
    name: "Capture to Open Brain",
    type: 3, // MESSAGE — appears under right-click → Apps
  },
];

const base = GUILD_ID
  ? `https://discord.com/api/v10/applications/${APPLICATION_ID}/guilds/${GUILD_ID}/commands`
  : `https://discord.com/api/v10/applications/${APPLICATION_ID}/commands`;

const res = await fetch(base, {
  method: "PUT",
  headers: {
    Authorization: `Bot ${BOT_TOKEN}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify(commands),
});

if (!res.ok) {
  console.error("Command registration failed:", res.status, await res.text());
  process.exit(1);
}

const registered = await res.json();
console.log(
  `Registered ${registered.length} command(s)${GUILD_ID ? ` to guild ${GUILD_ID}` : " globally"}:`,
);
for (const c of registered) {
  console.log(`  - ${c.name} (type ${c.type}, id ${c.id})`);
}
if (!GUILD_ID) {
  console.log("\nGlobal commands can take up to 1 hour to appear in clients.");
}
