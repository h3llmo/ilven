import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import fastifyStatic from "@fastify/static";
import type { FastifyReply, FastifyRequest } from "fastify";
import sharp from "sharp";
import { z } from "zod";
import { badRequest, createCallerAuthenticator, createServer, env, HttpError, listen, retry, secret, type Caller } from "@ilven/common";
import { mountMcp, McpServer } from "@ilven/common/mcp";
import { aiZones, AI_INSTRUCTIONS, AI_SCHEMA, type AiAnswer } from "./zones.ts";
import { Settings } from "./settings.ts";

/**
 * Homework cleaner: a photographed worksheet, straightened and whitened, with the handwriting erased inside the zones
 * the user approves, so it can be printed and done again. Zones are proposed by a local model or, when the user opted
 * in, by the AI service for apps (Ilven-AI). The image work runs in the engine sidecar (no internet access); results
 * go to the user's Locke vault with the user's own login. The app keeps no pages: only each user's AI choice.
 */
const PREFIX = "/apps/homework-cleaner";
const A = `${PREFIX}/api`;
const APP_ID = "homework-cleaner";
const MAX_IMAGE = 30 * 1024 * 1024;
const ENGINE = env("ENGINE_URL", "http://homework-cleaner-engine:8000");
const engineToken = secret("ENGINE_TOKEN");
const VAULT = env("VAULT_URL", "http://app-locke-vault:8080/apps/locke-vault/api");
const ILVEN_AI = env("ILVEN_AI_URL", "http://ilven-ai:3000");
const appSecret = readFileSync(env("APP_SECRET_FILE"), "utf8").trim();
const settings = new Settings(join(env("DATA_DIR", "/data"), "settings.json"), appSecret);

const web = createServer({ bodyLimit: 1024 * 1024 });
// Only the user's own login: AI requests forward it as proof that the user is present.
const auth = createCallerAuthenticator({ allowApiKey: false });
web.addContentTypeParser(/^image\//, { parseAs: "buffer", bodyLimit: MAX_IMAGE }, (_r, b, done) => done(null, b));
const image = (b: unknown) => {
  if (!Buffer.isBuffer(b) || !b.length) throw badRequest("Send the image as the request body (Content-Type: image/…)");
  return b;
};

async function engine(path: string, body: Buffer, accept: "json" | "binary" = "binary") {
  const r = await fetch(`${ENGINE}${path}`, { method: "POST", headers: { "x-engine-token": engineToken, "content-type": "application/octet-stream" }, body: new Uint8Array(body) });
  if (!r.ok) {
    const d = (await r.json().catch(() => null)) as { message?: string } | null;
    throw new HttpError(r.status === 400 || r.status === 413 ? 400 : 502, "engine_error", d?.message ?? "The image engine failed");
  }
  return accept === "json" ? r.json() : { type: r.headers.get("content-type") ?? "application/octet-stream", bytes: Buffer.from(await r.arrayBuffer()) };
}
const sendBinary = (reply: FastifyReply, b: { type: string; bytes: Buffer }) =>
  reply.header("content-type", b.type).header("cache-control", "private, no-store").send(b.bytes);

web.get(`${A}/me`, async (req) => {
  const c = await auth(req);
  return { aiOptIn: await settings.aiOptIn(c.sub) };
});
web.put(`${A}/settings`, async (req) => {
  const c = await auth(req);
  const b = z.object({ aiOptIn: z.boolean() }).parse(req.body);
  await settings.setAiOptIn(c.sub, b.aiOptIn);
  return { aiOptIn: b.aiOptIn };
});

// ---------- image steps (engine) ----------
web.post(`${A}/corners`, async (req) => { await auth(req); return engine("/corners", image(req.body), "json"); });
web.post(`${A}/scan`, async (req, reply) => {
  await auth(req);
  const { corners } = z.object({ corners: z.string().max(400).optional() }).parse(req.query);
  return sendBinary(reply, (await engine(`/scan${corners ? `?corners=${encodeURIComponent(corners)}` : ""}`, image(req.body))) as { type: string; bytes: Buffer });
});
web.post(`${A}/propose`, async (req) => { await auth(req); return engine("/propose", image(req.body), "json"); });
web.post(`${A}/clean`, async (req, reply) => {
  await auth(req);
  const { zones } = z.object({ zones: z.string().max(60_000) }).parse(req.query);
  return sendBinary(reply, (await engine(`/clean?zones=${encodeURIComponent(zones)}`, image(req.body))) as { type: string; bytes: Buffer });
});
web.post(`${A}/pdf`, async (req, reply) => {
  await auth(req);
  return sendBinary(reply, (await engine("/pdf", image(req.body))) as { type: string; bytes: Buffer });
});

// ---------- AI proposals (only for users who opted in; the page leaves the server to the AI provider) ----------
web.post(`${A}/propose-ai`, async (req, reply) => {
  const c = await auth(req);
  if (!(await settings.aiOptIn(c.sub))) return reply.status(403).send({ error: "ai_off", message: "Turn on AI in the settings first." });
  // A reduced copy is enough to locate handwriting: fewer bytes leave the server.
  const page = image(req.body);
  const meta = await sharp(page).metadata();
  const small = await sharp(page).resize({ width: 1400, withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
  const r = await fetch(`${ILVEN_AI}/internal/tasks/vision`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      app: APP_ID, secret: appSecret, userToken: c.credential, instructions: AI_INSTRUCTIONS,
      prompt: "Find every handwritten mark on this worksheet.", image: { mediaType: "image/jpeg", data: small.toString("base64") }, schema: AI_SCHEMA,
    }),
  });
  const d = (await r.json().catch(() => null)) as { output?: AiAnswer; error?: string; message?: string } | null;
  if (!r.ok || !d?.output) {
    const code = d?.error ?? "ai_error";
    const status = r.status === 429 ? 429 : code === "app_not_allowed" || code === "ai_disabled" ? 409 : 502;
    return reply.status(status).send({ error: code, message: d?.message ?? "The AI couldn't analyse this page." });
  }
  return { zones: aiZones(d.output, { width: meta.width ?? 1, height: meta.height ?? 1 }) };
});

// ---------- vault (the user's own login, conventional calls) ----------
async function vault(c: Caller, path: string, init: RequestInit = {}) {
  const r = await fetch(`${VAULT}${path}`, { ...init, headers: { ...(init.headers ?? {}), authorization: `Bearer ${c.credential}` } });
  if (!r.ok) {
    const d = (await r.json().catch(() => null)) as { error?: string; message?: string } | null;
    throw new HttpError(r.status === 404 ? 404 : r.status === 413 || d?.error === "quota_exceeded" ? 409 : 502, d?.error ?? "vault_error", d?.message ?? "The vault is unavailable");
  }
  return r;
}
interface VaultVersion { n: number; app: string; operation: string; contentType: string }
interface VaultItem { id: string; title: string; currentVersion: number; updatedAt: string; versions: VaultVersion[] }
const idParam = (p: unknown) => z.object({ id: z.uuid() }).parse(p).id;

web.get(`${A}/vault/items`, async (req) => {
  const c = await auth(req);
  const { cursor } = z.object({ cursor: z.string().max(40).optional() }).parse(req.query);
  const r = (await (await vault(c, `/items?limit=40${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)).json()) as { items: VaultItem[]; cursor?: string | null };
  return {
    items: r.items.filter((i) => i.versions.some((v) => /^image\//.test(v.contentType))).map((i) => ({
      id: i.id, title: i.title, updatedAt: i.updatedAt, cleaned: i.versions.some((v) => v.app === APP_ID && v.operation === "clean"),
    })),
    cursor: r.cursor ?? null,
  };
});
web.get(`${A}/vault/items/:id/thumb`, async (req, reply) => {
  const c = await auth(req);
  const r = await vault(c, `/items/${idParam(req.params)}/content?size=thumb`);
  return sendBinary(reply, { type: r.headers.get("content-type") ?? "image/webp", bytes: Buffer.from(await r.arrayBuffer()) });
});
/** The photo to work on: for a page cleaned before, its first version (the photo as taken); else the current one. */
web.get(`${A}/vault/items/:id/photo`, async (req, reply) => {
  const c = await auth(req);
  const id = idParam(req.params);
  const item = (await (await vault(c, `/items/${id}`)).json()) as VaultItem;
  const cleaned = item.versions.some((v) => v.app === APP_ID && v.operation === "clean");
  const r = await vault(c, `/items/${id}/versions/${cleaned ? 1 : item.currentVersion}/content`);
  return reply.header("x-item-title", encodeURIComponent(item.title)).header("x-item-cleaned", String(cleaned))
    .header("content-type", r.headers.get("content-type") ?? "image/jpeg").header("cache-control", "private, no-store")
    .send(Buffer.from(await r.arrayBuffer()));
});
/** Keep a photo in the vault (new item): the first version of a homework page. */
web.post(`${A}/vault/items`, async (req, reply) => {
  const c = await auth(req);
  const { title } = z.object({ title: z.string().trim().min(1).max(200) }).parse(req.query);
  const body = image(req.body);
  const r = await vault(c, `/items?title=${encodeURIComponent(title)}&app=${APP_ID}`, { method: "POST", headers: { "content-type": String(req.headers["content-type"]) }, body: new Uint8Array(body) });
  return reply.status(201).send(await r.json());
});
/** The cleaned page as a new version of the item. */
web.post(`${A}/vault/items/:id/clean`, async (req, reply) => {
  const c = await auth(req);
  const { zones } = z.object({ zones: z.coerce.number().int().min(0).max(1000).default(0) }).parse(req.query);
  const body = image(req.body);
  const r = await vault(c, `/items/${idParam(req.params)}/versions?app=${APP_ID}&operation=clean&note=${encodeURIComponent(`${zones} zone(s) cleaned`)}`, {
    method: "POST", headers: { "content-type": String(req.headers["content-type"]) }, body: new Uint8Array(body),
  });
  return reply.status(201).send(await r.json());
});

const here = dirname(fileURLToPath(import.meta.url));
web.register(fastifyStatic, { root: join(here, "web"), prefix: `${PREFIX}/`, index: "index.html" });
web.get(PREFIX, (_req: FastifyRequest, reply: FastifyReply) => reply.redirect(`${PREFIX}/`));

// ---------- MCP server: no tools yet (the app is used through its own page); registration needs one ----------
const mcp = createServer();
mountMcp(mcp, "/mcp", async () => new McpServer({ name: APP_ID, version: "0.1.0" }));

await listen(web, 8080);
await listen(mcp, 8081);

// ---------- Register with Nevli (in the background; the app works without it, except AI proposals) ----------
const nevli = env("NEVLI_INTERNAL_URL", "http://nevli:3001");
void retry("register with Nevli", async () => {
  const res = await fetch(`${nevli}/internal/apps/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: APP_ID, name: "Homework cleaner", mcpUrl: env("APP_MCP_URL", "http://app-homework-cleaner:8081/mcp"), baseUrl: `${PREFIX}/`, secret: appSecret }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  console.log("[homework-cleaner] registered with Nevli");
}, 1000, 3000).catch((e) => console.error("[homework-cleaner] registration with Nevli failed", e));
