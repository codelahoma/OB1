/**
 * discord-capture — Capture Discord messages into Open Brain.
 *
 * Receives Discord HTTPS Interactions (slash commands and message commands)
 * and inserts captured text into the `thoughts` table with an embedding and
 * extracted metadata. Mirrors the slack-capture flow, adapted for Discord's
 * request/response model — Discord pushes interactions over HTTPS instead of
 * holding a Gateway WebSocket, so this fits cleanly into a Supabase Edge
 * Function with no long-running process required.
 *
 * Supported interactions:
 *   - /capture <text> ............ explicit user-typed capture
 *   - "Capture to Open Brain" .... right-click any message → Apps menu
 *
 * Discord requires:
 *   - Ed25519 signature verification on every request
 *   - PING (type=1) responses for the endpoint health check
 *   - A response within 3 seconds (we DEFER and follow up later)
 *
 * Env:
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY ... auto-injected by Supabase
 *   OPENROUTER_API_KEY ....................... embeddings + metadata
 *   DISCORD_PUBLIC_KEY ....................... from Discord Developer Portal
 *   DISCORD_APPLICATION_ID ................... for follow-up webhook URL
 */

import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

const OPENROUTER_BASE = "https://openrouter.ai/api/v1";
const DISCORD_API = "https://discord.com/api/v10";

// ── Discord interaction types & response types ──────────────────────────────

const INTERACTION_PING = 1;
const INTERACTION_APPLICATION_COMMAND = 2;

const RESPONSE_PONG = 1;
const RESPONSE_CHANNEL_MESSAGE = 4;
const RESPONSE_DEFERRED_CHANNEL_MESSAGE = 5;

const COMMAND_TYPE_CHAT_INPUT = 1;   // /capture
const COMMAND_TYPE_MESSAGE = 3;      // right-click → Apps → Capture

const EPHEMERAL_FLAG = 1 << 6;       // 64 — message visible only to invoker

// ── Lazy env / client (so tests can import without all env present) ─────────

let _supabase: SupabaseClient | null = null;
function getSupabase(): SupabaseClient {
  if (_supabase) return _supabase;
  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  _supabase = createClient(url, key);
  return _supabase;
}

// ── Signature verification (Ed25519) ────────────────────────────────────────

/**
 * Discord signs every interaction with Ed25519. We verify using the WebCrypto
 * API with a raw public key. If verification fails, return 401 — Discord will
 * reject the endpoint at registration time if we ever skip this.
 */
async function verifyDiscordSignature(
  rawBody: string,
  signatureHex: string,
  timestamp: string,
): Promise<boolean> {
  if (!signatureHex || !timestamp) return false;
  const publicKeyHex = Deno.env.get("DISCORD_PUBLIC_KEY") ?? "";
  if (!publicKeyHex) return false;
  try {
    const publicKey = await crypto.subtle.importKey(
      "raw",
      hexToArrayBuffer(publicKeyHex),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const data = new TextEncoder().encode(timestamp + rawBody);
    return await crypto.subtle.verify(
      "Ed25519",
      publicKey,
      hexToArrayBuffer(signatureHex),
      data,
    );
  } catch (err) {
    console.error("Signature verification threw:", err);
    return false;
  }
}

function hexToArrayBuffer(hex: string): ArrayBuffer {
  const buf = new ArrayBuffer(hex.length / 2);
  const view = new Uint8Array(buf);
  for (let i = 0; i < view.length; i++) {
    view[i] = parseInt(hex.substr(i * 2, 2), 16);
  }
  return buf;
}

// ── Capture pipeline (mirrors slack-capture) ────────────────────────────────

async function getEmbedding(text: string): Promise<number[]> {
  const r = await fetch(`${OPENROUTER_BASE}/embeddings`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${Deno.env.get("OPENROUTER_API_KEY") ?? ""}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "openai/text-embedding-3-small",
      input: text,
    }),
  });
  const d = await r.json();
  return d.data[0].embedding;
}

async function extractMetadata(text: string): Promise<Record<string, unknown>> {
  const r = await fetch(`${OPENROUTER_BASE}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${Deno.env.get("OPENROUTER_API_KEY") ?? ""}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "openai/gpt-4o-mini",
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: `Extract metadata from the user's captured thought. Return JSON with:
- "people": array of people mentioned (empty if none)
- "action_items": array of implied to-dos (empty if none)
- "dates_mentioned": array of dates YYYY-MM-DD (empty if none)
- "topics": array of 1-3 short topic tags (always at least one)
- "type": one of "observation", "task", "idea", "reference", "person_note"
Only extract what's explicitly there.`,
        },
        { role: "user", content: text },
      ],
    }),
  });
  const d = await r.json();
  try {
    return JSON.parse(d.choices[0].message.content);
  } catch {
    return { topics: ["uncategorized"], type: "observation" };
  }
}

// ── Discord follow-up (after DEFERRED response) ─────────────────────────────

/**
 * Edit the deferred interaction response. Discord gives us a 15-minute window
 * with the interaction token to send a follow-up message. This is how we
 * confirm capture without blocking the initial 3-second response budget.
 */
async function sendFollowup(
  interactionToken: string,
  content: string,
): Promise<void> {
  const applicationId = Deno.env.get("DISCORD_APPLICATION_ID") ?? "";
  const url = `${DISCORD_API}/webhooks/${applicationId}/${interactionToken}/messages/@original`;
  const r = await fetch(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content, flags: EPHEMERAL_FLAG }),
  });
  if (!r.ok) {
    console.error("Discord follow-up failed:", r.status, await r.text());
  }
}

// ── Capture handler ─────────────────────────────────────────────────────────

type CaptureContext = {
  text: string;
  authorUsername: string;
  authorId: string;
  guildId: string | null;
  channelId: string | null;
  sourceMessageId: string | null;
  interactionToken: string;
};

/**
 * Run the capture pipeline and send a follow-up. Called from waitUntil() so it
 * keeps running after we've already returned the DEFERRED response.
 */
async function captureAndConfirm(ctx: CaptureContext): Promise<void> {
  const text = ctx.text.trim();
  if (!text) {
    await sendFollowup(ctx.interactionToken, "Nothing to capture (empty message).");
    return;
  }

  const supabase = getSupabase();

  // Dedupe: if a user fires the same message-command twice on the same Discord
  // message, we'd otherwise insert it twice. Source message ID is only present
  // for the right-click message command, not /capture, so the slash command
  // path falls through to a fresh insert.
  if (ctx.sourceMessageId) {
    const { data: existing } = await supabase
      .from("thoughts")
      .select("id")
      .contains("metadata", { discord_message_id: ctx.sourceMessageId })
      .limit(1);
    if (existing && existing.length > 0) {
      await sendFollowup(
        ctx.interactionToken,
        "Already captured (this message is in your Open Brain).",
      );
      return;
    }
  }

  let embedding: number[];
  let metadata: Record<string, unknown>;
  try {
    [embedding, metadata] = await Promise.all([
      getEmbedding(text),
      extractMetadata(text),
    ]);
  } catch (err) {
    console.error("Embedding/metadata failed:", err);
    await sendFollowup(
      ctx.interactionToken,
      `Failed to embed or extract metadata: ${(err as Error).message}`,
    );
    return;
  }

  const { error } = await supabase.from("thoughts").insert({
    content: text,
    embedding,
    metadata: {
      ...metadata,
      source: "discord",
      discord_guild_id: ctx.guildId,
      discord_channel_id: ctx.channelId,
      discord_author_id: ctx.authorId,
      discord_author_username: ctx.authorUsername,
      discord_message_id: ctx.sourceMessageId,
    },
  });

  if (error) {
    console.error("Supabase insert error:", error);
    await sendFollowup(
      ctx.interactionToken,
      `Failed to capture: ${error.message}`,
    );
    return;
  }

  const meta = metadata as Record<string, unknown>;
  let confirmation = `Captured as **${meta.type || "thought"}**`;
  if (Array.isArray(meta.topics) && meta.topics.length > 0) {
    confirmation += ` — ${(meta.topics as string[]).join(", ")}`;
  }
  if (Array.isArray(meta.people) && meta.people.length > 0) {
    confirmation += `\nPeople: ${(meta.people as string[]).join(", ")}`;
  }
  if (Array.isArray(meta.action_items) && meta.action_items.length > 0) {
    confirmation += `\nAction items: ${(meta.action_items as string[]).join("; ")}`;
  }
  await sendFollowup(ctx.interactionToken, confirmation);
}

// ── Interaction parsing ─────────────────────────────────────────────────────

type InteractionBody = {
  type: number;
  id: string;
  token: string;
  application_id: string;
  guild_id?: string;
  channel_id?: string;
  member?: { user?: { id: string; username: string } };
  user?: { id: string; username: string };
  data?: {
    type?: number;
    name?: string;
    options?: Array<{ name: string; type: number; value: string }>;
    target_id?: string;
    resolved?: {
      messages?: Record<
        string,
        { id: string; content: string; author: { id: string; username: string } }
      >;
    };
  };
};

function getInvoker(body: InteractionBody): { id: string; username: string } {
  return body.member?.user ?? body.user ?? { id: "unknown", username: "unknown" };
}

function buildContext(body: InteractionBody): CaptureContext | null {
  const data = body.data;
  if (!data) return null;
  const invoker = getInvoker(body);

  // /capture <text>
  if (data.type === COMMAND_TYPE_CHAT_INPUT && data.name === "capture") {
    const textOpt = data.options?.find((o) => o.name === "text");
    return {
      text: textOpt?.value ?? "",
      authorUsername: invoker.username,
      authorId: invoker.id,
      guildId: body.guild_id ?? null,
      channelId: body.channel_id ?? null,
      sourceMessageId: null,
      interactionToken: body.token,
    };
  }

  // Right-click → Apps → Capture to Open Brain
  if (data.type === COMMAND_TYPE_MESSAGE && data.target_id) {
    const msg = data.resolved?.messages?.[data.target_id];
    if (!msg) return null;
    return {
      text: msg.content,
      authorUsername: msg.author.username,
      authorId: msg.author.id,
      guildId: body.guild_id ?? null,
      channelId: body.channel_id ?? null,
      sourceMessageId: msg.id,
      interactionToken: body.token,
    };
  }

  return null;
}

// ── HTTP entrypoint ─────────────────────────────────────────────────────────

/**
 * Exported so the test harness can drive the handler without binding a port.
 * `Deno.serve(handleInteraction)` below wires it up for the live edge function.
 */
export async function handleInteraction(req: Request): Promise<Response> {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const signature = req.headers.get("x-signature-ed25519") ?? "";
  const timestamp = req.headers.get("x-signature-timestamp") ?? "";
  const rawBody = await req.text();

  const verified = await verifyDiscordSignature(rawBody, signature, timestamp);
  if (!verified) {
    return new Response("invalid request signature", { status: 401 });
  }

  let body: InteractionBody;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return new Response("invalid json", { status: 400 });
  }

  // Discord endpoint health check
  if (body.type === INTERACTION_PING) {
    return json({ type: RESPONSE_PONG });
  }

  if (body.type !== INTERACTION_APPLICATION_COMMAND) {
    // Discord accepts a generic channel-message response for unsupported types.
    // Returning PONG (1) here is invalid — PONG is only for PING requests.
    return json({
      type: RESPONSE_CHANNEL_MESSAGE,
      data: { content: "Unsupported interaction type.", flags: EPHEMERAL_FLAG },
    });
  }

  const ctx = buildContext(body);
  if (!ctx) {
    return json({
      type: RESPONSE_CHANNEL_MESSAGE,
      data: { content: "Unknown command.", flags: EPHEMERAL_FLAG },
    });
  }

  // Embedding + metadata + insert blow past Discord's 3s budget. DEFER and do
  // the work in the background; sendFollowup() patches the original response.
  // EdgeRuntime.waitUntil keeps the isolate alive after the Response resolves.
  // deno-lint-ignore no-explicit-any
  const runtime = (globalThis as any).EdgeRuntime;
  if (runtime?.waitUntil) {
    runtime.waitUntil(captureAndConfirm(ctx));
  } else {
    // Local/dev fallback — fire and forget without the runtime hook.
    captureAndConfirm(ctx).catch((err) =>
      console.error("captureAndConfirm error:", err)
    );
  }

  return json({
    type: RESPONSE_DEFERRED_CHANNEL_MESSAGE,
    data: { flags: EPHEMERAL_FLAG },
  });
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// Only bind a port when run as the entrypoint, not when imported by tests.
if (import.meta.main) {
  Deno.serve(handleInteraction);
}
