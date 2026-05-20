/**
 * Local smoke tests for the Discord interactions handler.
 *
 * Generates a throwaway Ed25519 keypair, signs synthetic Discord interaction
 * payloads with it, sets DISCORD_PUBLIC_KEY to the matching public key, and
 * drives the exported handler in-process. No network, no Supabase, no Discord
 * Developer Portal required.
 *
 * Run: deno test --allow-env --allow-net index.test.ts
 *
 * The --allow-net is only needed because the supabase-js import map pulls
 * type definitions at module load; the tests themselves don't hit the
 * network (the /capture test stubs globalThis.fetch).
 */
import {
  assertEquals,
  assertStringIncludes,
} from "jsr:@std/assert@1";

import { handleInteraction } from "./index.ts";

// ── Ed25519 keypair (one per test run) ──────────────────────────────────────

const keypair = await crypto.subtle.generateKey(
  { name: "Ed25519" },
  true,
  ["sign", "verify"],
) as CryptoKeyPair;

const publicKeyHex = bufToHex(
  await crypto.subtle.exportKey("raw", keypair.publicKey),
);
Deno.env.set("DISCORD_PUBLIC_KEY", publicKeyHex);
Deno.env.set("DISCORD_APPLICATION_ID", "test-app-id");
// Dummy Supabase env so the lazy client can construct. The /capture tests stub
// globalThis.fetch, so no real network call ever lands at this URL.
Deno.env.set("SUPABASE_URL", "https://test.supabase.invalid");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key");
Deno.env.set("OPENROUTER_API_KEY", "test-openrouter-key");

function bufToHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function signAndBuildRequest(payload: unknown): Promise<Request> {
  const body = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const sigBuf = await crypto.subtle.sign(
    "Ed25519",
    keypair.privateKey,
    new TextEncoder().encode(timestamp + body),
  );
  return new Request("https://example.test/", {
    method: "POST",
    headers: {
      "x-signature-ed25519": bufToHex(sigBuf),
      "x-signature-timestamp": timestamp,
      "content-type": "application/json",
    },
    body,
  });
}

// ── Tests ───────────────────────────────────────────────────────────────────

Deno.test("PING returns PONG", async () => {
  const req = await signAndBuildRequest({ type: 1 });
  const res = await handleInteraction(req);
  assertEquals(res.status, 200);
  const body = await res.json();
  assertEquals(body, { type: 1 });
});

Deno.test("missing signature headers → 401", async () => {
  const req = new Request("https://example.test/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: 1 }),
  });
  const res = await handleInteraction(req);
  assertEquals(res.status, 401);
});

Deno.test("invalid signature → 401", async () => {
  const body = JSON.stringify({ type: 1 });
  const timestamp = Math.floor(Date.now() / 1000).toString();
  // 64 bytes of zero — a syntactically valid but cryptographically bogus signature
  const fakeSig = "0".repeat(128);
  const req = new Request("https://example.test/", {
    method: "POST",
    headers: {
      "x-signature-ed25519": fakeSig,
      "x-signature-timestamp": timestamp,
      "content-type": "application/json",
    },
    body,
  });
  const res = await handleInteraction(req);
  assertEquals(res.status, 401);
});

Deno.test("GET method → 405", async () => {
  const res = await handleInteraction(
    new Request("https://example.test/", { method: "GET" }),
  );
  assertEquals(res.status, 405);
});

Deno.test("unsupported interaction type → ephemeral channel-message", async () => {
  // type 3 = MESSAGE_COMPONENT (button/menu interaction we don't handle)
  const req = await signAndBuildRequest({ type: 3, id: "x", token: "x", application_id: "x" });
  const res = await handleInteraction(req);
  assertEquals(res.status, 200);
  const body = await res.json();
  assertEquals(body.type, 4);
  assertEquals(body.data.flags, 64);
  assertStringIncludes(body.data.content, "Unsupported");
});

Deno.test("application command with unknown name → 'Unknown command' ephemeral", async () => {
  const req = await signAndBuildRequest({
    type: 2,
    id: "x",
    token: "x",
    application_id: "x",
    data: { type: 1, name: "definitely-not-capture" },
  });
  const res = await handleInteraction(req);
  assertEquals(res.status, 200);
  const body = await res.json();
  assertEquals(body.type, 4);
  assertEquals(body.data.flags, 64);
  assertStringIncludes(body.data.content, "Unknown");
});

Deno.test({
  name: "/capture slash command returns DEFERRED",
  // The handler intentionally fires captureAndConfirm() in the background and
  // returns immediately. The background work hits stubbed fetch + supabase-js
  // (which spins up its own fetch internally); we don't await it here because
  // the contract under test is the immediate response shape.
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
  // Stub fetch so the background captureAndConfirm doesn't hit OpenRouter or Discord.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({}), { status: 200 });
  try {
    const req = await signAndBuildRequest({
      type: 2,
      id: "x",
      token: "test-interaction-token",
      application_id: "x",
      guild_id: "g1",
      channel_id: "c1",
      member: { user: { id: "u1", username: "tester" } },
      data: {
        type: 1,
        name: "capture",
        options: [{ name: "text", type: 3, value: "hello from test" }],
      },
    });
    const res = await handleInteraction(req);
    assertEquals(res.status, 200);
    const body = await res.json();
    assertEquals(body.type, 5);          // DEFERRED_CHANNEL_MESSAGE
    assertEquals(body.data.flags, 64);   // ephemeral
  } finally {
    globalThis.fetch = originalFetch;
  }
  },
});

Deno.test({
  name: "'Capture to Open Brain' message command returns DEFERRED",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({}), { status: 200 });
  try {
    const req = await signAndBuildRequest({
      type: 2,
      id: "x",
      token: "test-interaction-token",
      application_id: "x",
      guild_id: "g1",
      channel_id: "c1",
      member: { user: { id: "u1", username: "tester" } },
      data: {
        type: 3,
        name: "Capture to Open Brain",
        target_id: "msg-123",
        resolved: {
          messages: {
            "msg-123": {
              id: "msg-123",
              content: "original message body",
              author: { id: "u2", username: "someone-else" },
            },
          },
        },
      },
    });
    const res = await handleInteraction(req);
    assertEquals(res.status, 200);
    const body = await res.json();
    assertEquals(body.type, 5);
    assertEquals(body.data.flags, 64);
  } finally {
    globalThis.fetch = originalFetch;
  }
  },
});
