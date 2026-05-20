# Discord Capture

> Capture messages from Discord into Open Brain — the same outcome as Slack capture, adapted for Discord's HTTPS Interactions model.

## What It Does

Adds two ways to push a Discord message into your `thoughts` table:

1. **`/capture <text>`** — slash command, available in any channel where the app is installed.
2. **Right-click any message → Apps → Capture to Open Brain** — captures someone else's message (or your own past one) without retyping.

Captures are embedded, classified, and stored exactly like Slack capture, with Discord-specific metadata (guild, channel, author, message ID). Response is ephemeral (only the invoker sees the confirmation), so a busy channel doesn't get spammed.

### Why slash commands instead of auto-monitoring channels

Slack pushes a webhook for every channel message — perfect for a serverless function. Discord does **not**. Auto-monitoring channels requires a persistent Gateway (WebSocket) connection, which can't run inside a Supabase Edge Function. This integration uses Discord's HTTPS Interactions instead: capture is explicit per-message, the function is stateless, and nothing has to run between captures.

## Prerequisites

- Working Open Brain setup ([guide](../../docs/01-getting-started.md))
- A Discord account with permission to add apps to your server
- Discord Developer Portal access (free)
- Supabase CLI ([install instructions](https://supabase.com/docs/guides/local-development/cli/getting-started); `npm i -g supabase` is not supported)
- OpenRouter API key (reused from your main Open Brain setup)
- Node 18+ locally (only for the one-time command registration script)

## Credential Tracker

Copy this block into a text editor and fill it in as you go.

```text
DISCORD CAPTURE -- CREDENTIAL TRACKER
--------------------------------------

FROM YOUR OPEN BRAIN SETUP
  OpenRouter API key:        ____________

DISCORD INFO
  Server name:               ____________
  Server (Guild) ID:         ____________   # optional, only for testing

GENERATED IN DEVELOPER PORTAL
  Application ID:            ____________
  Public Key:                ____________   # used to verify request signatures
  Bot Token:                 ____________   # only used for command registration

DEPLOYED
  Edge Function URL:         https://____________.supabase.co/functions/v1/discord-capture

--------------------------------------
```

---

## Step 1: Create the Discord Application

1. Go to <https://discord.com/developers/applications> → **New Application**
2. Name it "Open Brain", **Create**
3. On the **General Information** tab, copy:
   - **Application ID**
   - **Public Key**
4. On the **Bot** tab → **Reset Token** → copy the bot token (used once for command registration; not needed at runtime)

> You do **not** need to enable any Privileged Gateway Intents. This integration uses HTTPS Interactions only — no Gateway connection.

## Step 2: Deploy the Edge Function

```bash
supabase functions new discord-capture
```

Copy the contents of [`index.ts`](./index.ts) and [`deno.json`](./deno.json) from this folder into the generated `supabase/functions/discord-capture/` directory.

Set the required secrets:

```bash
supabase secrets set OPENROUTER_API_KEY=your-openrouter-key
supabase secrets set DISCORD_PUBLIC_KEY=your-discord-public-key
supabase secrets set DISCORD_APPLICATION_ID=your-discord-application-id
```

> `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are auto-injected by Supabase — don't set them manually.

Deploy:

```bash
supabase functions deploy discord-capture --no-verify-jwt
```

Copy the resulting URL — it looks like `https://YOUR_PROJECT_REF.supabase.co/functions/v1/discord-capture`. You'll paste it into Discord in Step 4.

## Step 3: Register the Commands

From this folder:

```bash
DISCORD_APPLICATION_ID=your-app-id \
DISCORD_BOT_TOKEN=your-bot-token \
node register-commands.mjs
```

Pass `DISCORD_GUILD_ID=...` if you want the commands to appear instantly in one server (useful for testing). Without it, the commands register globally and can take up to an hour to propagate to clients.

You should see:

```text
Registered 2 command(s) ...:
  - capture (type 1, id ...)
  - Capture to Open Brain (type 3, id ...)
```

## Step 4: Point Discord at the Edge Function

1. Developer Portal → your app → **General Information**
2. Paste your Edge Function URL into **Interactions Endpoint URL**
3. **Save Changes**

Discord sends a signed PING the moment you save. If the function answers correctly the URL is accepted; if not, you'll see a red error. Almost always that means `DISCORD_PUBLIC_KEY` is wrong or the function failed to deploy.

## Step 5: Install to Your Server

1. Developer Portal → your app → **Installation**
2. Under **Install Link** choose **Discord Provided Link** and copy the URL
3. Open the URL, pick your server, **Authorize**

The bot doesn't need any message-content permissions — slash commands and message commands only need the `applications.commands` scope, which is set by default.

## Step 6: Test It

In any channel:

```text
/capture Sarah is thinking about leaving her job to start a consulting business
```

Within a few seconds you'll see an ephemeral reply:

```text
Captured as person_note — career, consulting
People: Sarah
Action items: Check in with Sarah about consulting plans
```

Then in Supabase → Table Editor → `thoughts`, you'll see one new row with `metadata.source = "discord"`.

Also try right-click on someone else's message → **Apps → Capture to Open Brain**.

## Expected Outcome

Each capture adds a row to `thoughts` with:

- `content` — the message text
- `embedding` — 1536-dimensional vector for semantic search
- `metadata.source` — `"discord"`
- `metadata.discord_guild_id`, `discord_channel_id`, `discord_author_id`, `discord_author_username`
- `metadata.discord_message_id` — present only for the right-click message command (used for deduplication)
- Standard classifier output: `type`, `topics`, `people`, `action_items`, `dates_mentioned`

Search via your Open Brain MCP server's `search_thoughts` tool from any connected AI client.

## Troubleshooting

**Discord rejects the Interactions Endpoint URL with "Validation failed"**
Public key mismatch or the function isn't deployed. Re-check `DISCORD_PUBLIC_KEY` matches the Developer Portal value exactly, then re-deploy.

**`/capture` shows "The application did not respond"**
The function deferred but the follow-up failed. Check `supabase functions logs discord-capture` — usually a wrong `OPENROUTER_API_KEY`, an `DISCORD_APPLICATION_ID` that doesn't match the live app, or a Supabase insert error.

**Commands don't appear in Discord**
Global registration takes up to an hour. For instant iteration, re-run `register-commands.mjs` with `DISCORD_GUILD_ID=...`.

**Right-click message command captures the same message twice**
The function dedupes on `metadata.discord_message_id`, so re-runs against the same message return "Already captured." If you're seeing real duplicates, the metadata field isn't being written — confirm the function code matches `index.ts` in this folder.

**Confirmation is visible to everyone in the channel**
It shouldn't be — the function always sets the ephemeral flag. If you're seeing public responses, the function code is out of date; redeploy from `index.ts`.

## What You Just Built

A Discord-native capture path into your Open Brain. Anything you type with `/capture`, or any message you flag via right-click, gets embedded, classified, and stored — searchable from any MCP-connected AI alongside your Slack captures, your tool-driven captures, and every other source you wire up.

---

*Part of the [Open Brain project](https://github.com/NateBJones-Projects/OB1).*
