import { z } from "zod";
import { APICallError } from "ai";
import { createIdentityVerifier, createServer, env, HttpError, listen, secret, unauthorized } from "@ilven/common";
import { Confirmations } from "./confirm.ts";
import { runChat, type Preset } from "./core.ts";
import { connectConnex } from "./mcp-client.ts";
import { languageModel, type ProviderConfig } from "./providers.ts";
import { RateLimit, runVisionTask, visionTaskBody } from "./tasks.ts";

const NEVLI = env("NEVLI_INTERNAL_URL", "http://nevli:3001");
const internalToken = secret("ILVEN_INTERNAL_TOKEN");
const confirmations = new Confirmations(Buffer.from(secret("ILVEN_AI_CONFIRM_KEY"), "hex"));
const idp = createIdentityVerifier();

type Session =
  | { status: "not_registered" | "no_connex" | "ai_disabled" | "no_api_key" }
  | { status: "ok"; app: { id: string; name: string }; preset: Preset; mcpUrl: string; apiKey: string | null; provider: ProviderConfig };

async function loadSession(sub: string, appId: string, peek = false): Promise<Session> {
  const res = await fetch(`${NEVLI}/internal/ai/session`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-ilven-internal-token": internalToken },
    body: JSON.stringify({ sub, appId, peek }),
  });
  if (!res.ok) throw new HttpError(502, "nevli_unavailable", "Nevli is unavailable");
  return (await res.json()) as Session;
}

const STATUS_REPLIES: Record<string, string> = {
  not_registered: "You need an Ilven account to use the assistant. Register in Ilven-Account, then come back.",
  no_connex: "This app is not connected to the Ilven assistant for your account.",
  ai_disabled: "The Ilven assistant is not enabled on this platform (no AI provider is configured). The app still works normally.",
  no_api_key: "Your Ilven API key is missing or revoked, so the assistant can't act for you. You can issue a new one in Ilven-Account.",
};

const chatBody = z.object({
  app: z.string().regex(/^[a-z0-9][a-z0-9-]{0,30}$/),
  messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(8000) })).min(1).max(40),
  pageContext: z.unknown().optional(),
  confirmation: z.string().max(1000).optional(),
});

const app = createServer({ bodyLimit: 512 * 1024 });

async function identify(req: Parameters<typeof idp.tokenFrom>[0]) {
  const t = idp.tokenFrom(req);
  if (!t) throw unauthorized();
  try {
    return await idp.verify(t);
  } catch {
    throw unauthorized("Invalid or expired token");
  }
}

app.get("/ai/api/status", async (req) => {
  const id = await identify(req);
  const { app: appId } = z.object({ app: z.string().min(1) }).parse(req.query);
  const s = await loadSession(id.sub, appId, true);
  return {
    status: s.status,
    ...(s.status === "ok" ? { app: s.app, preset: { name: s.preset.name, allowedTools: s.preset.tools.length, conversation: s.preset.conversation } } : { message: STATUS_REPLIES[s.status] }),
  };
});

app.post("/ai/api/chat", async (req) => {
  const id = await identify(req);
  const body = chatBody.parse(req.body);
  const s = await loadSession(id.sub, body.app);
  if (s.status !== "ok") return { status: s.status, reply: STATUS_REPLIES[s.status], actions: [] };

  const caller = s.preset.tools.length ? await connectConnex(s.mcpUrl, s.apiKey) : { list: async () => [], call: async () => { throw new Error("unreachable"); }, close: async () => {} };
  try {
    const result = await runChat(s.app.name, s.preset, body, {
      model: languageModel(s.provider),
      guardModel: languageModel(s.provider, s.provider.guardModel),
      caller,
      confirmations,
      sub: id.sub,
      appId: s.app.id,
    });
    req.log.info({ app: s.app.id, preset: s.preset.name, conversation: s.preset.conversation, actions: result.actions.map((a) => `${a.tool}:${a.ok}`), refused: result.refused }, "chat turn");
    return { status: "ok", ...result };
  } catch (e) {
    if (APICallError.isInstance(e)) {
      req.log.warn({ provider: s.provider.id, status: e.statusCode }, "AI provider error");
      throw new HttpError(502, "provider_error", `The AI provider rejected the request${e.statusCode ? ` (HTTP ${e.statusCode})` : ""}.`);
    }
    throw e;
  } finally {
    await caller.close();
  }
});

// ---------- AI service for apps (§6) ----------
// Internal route: the gateway only forwards /ai/api/*, so only backends on the compose network reach it. The app proves
// itself with its secret (checked by Nevli), the user with their live login; Nevli releases the provider only for an
// integration an admin allowed. No tools, no actions; request and answer content are never logged.
const taskLimit = new RateLimit(Number(env("ILVEN_AI_TASKS_PER_HOUR", "60")));
app.post("/internal/tasks/vision", { bodyLimit: 10 * 1024 * 1024 }, async (req, reply) => {
  const t = visionTaskBody.parse(req.body);
  let sub: string;
  try { sub = (await idp.verify(t.userToken)).sub; } catch { throw unauthorized("The user's login is invalid or expired"); }
  const res = await fetch(`${NEVLI}/internal/ai/app-task`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-ilven-internal-token": internalToken },
    body: JSON.stringify({ id: t.app, secret: t.secret, sub }),
  });
  if (res.status === 401) throw unauthorized("Unknown app or wrong app secret");
  if (!res.ok) throw new HttpError(502, "nevli_unavailable", "Nevli is unavailable");
  const s = (await res.json()) as { status: string; provider?: ProviderConfig };
  if (s.status !== "ok" || !s.provider) {
    const message = s.status === "app_not_allowed" ? "The AI service is not enabled for this app (Nevli-Web › Apps)."
      : s.status === "ai_disabled" ? "No AI provider is configured." : "Not registered with Ilven.";
    return reply.status(s.status === "not_registered" ? 403 : 409).send({ error: s.status, message });
  }
  if (!taskLimit.take(`${t.app}|${sub}`)) return reply.status(429).send({ error: "rate_limited", message: "Too many AI requests; try again later." });
  const started = Date.now();
  try {
    const output = await runVisionTask(languageModel(s.provider), t);
    req.log.info({ app: t.app, provider: s.provider.id, ms: Date.now() - started }, "vision task");
    return { output };
  } catch (e) {
    req.log.warn({ app: t.app, provider: s.provider.id, error: e instanceof Error ? e.name : "error" }, "vision task failed");
    if (e instanceof RangeError) throw new HttpError(400, "bad_request", "The image is empty or too large");
    if (APICallError.isInstance(e)) throw new HttpError(502, "provider_error", `The AI provider rejected the request${e.statusCode ? ` (HTTP ${e.statusCode})` : ""}.`);
    throw new HttpError(502, "no_answer", "The AI didn't return a usable answer.");
  }
});

await listen(app, 3000);
