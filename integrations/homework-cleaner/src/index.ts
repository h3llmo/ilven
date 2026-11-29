import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import fastifyStatic from "@fastify/static";
import type { FastifyReply, FastifyRequest } from "fastify";
import sharp from "sharp";
import { z } from "zod";
import { badRequest, createCallerAuthenticator, createServer, env, HttpError, listen, retry, secret, type Caller } from "@ilven/common";
import { mountMcp, McpServer } from "@ilven/common/mcp";
import { aiZones, AI_INSTRUCTIONS, AI_SCHEMA, type AiAnswer, type Zone } from "./zones.ts";
import { NotFound, Store, type Page, type Project } from "./store.ts";
import { Settings } from "./settings.ts";

/**
 * Homework cleaner: a photographed worksheet, straightened and whitened, with the handwriting erased inside the zones
 * the user approves, so it can be printed and done again. Zones are proposed by a local model or, when the user opted
 * in, by the AI service for apps (Ilven-AI). The image work runs in the engine sidecar (no internet access); results
 * go to the user's Locke vault with the user's own login. Work in progress is kept as projects (drafts, encrypted per
 * user, see store.ts): photos taken on a phone are processed in the background and finished later, maybe elsewhere.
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

// ---------- projects: drafts of pages, processed in the background, finished later (maybe on another device) ----------
const DRAFT_DAYS = Number(env("HOMEWORK_DRAFT_DAYS", "60"));
const QUOTA = Number(env("HOMEWORK_QUOTA_BYTES", String(1024 * 1024 * 1024)));
const store = new Store(join(env("DATA_DIR", "/data"), "projects"), readFileSync(env("DATA_KEY_FILE"), "utf8").trim(), QUOTA);
type Pt = [number, number];
const zoneSchema = z.object({
  x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().positive().max(1), h: z.number().positive().max(1),
  mode: z.enum(["clear", "color"]), review: z.boolean().optional(), source: z.enum(["ai", "local", "user"]).optional(),
});
const zonesSchema = z.array(zoneSchema).max(200);
const cornersSchema = z.array(z.tuple([z.number().min(-0.1).max(1.1), z.number().min(-0.1).max(1.1)])).length(4);
const ids = (p: unknown) => z.object({ pid: z.uuid(), page: z.uuid().optional() }).parse(p) as { pid: string; page: string };
const engineZones = (zs: Zone[]) => JSON.stringify(zs.map(({ x, y, w, h, mode }) => ({ x: +x.toFixed(5), y: +y.toFixed(5), w: +w.toFixed(5), h: +h.toFixed(5), mode })));

/** The photo as kept: orientation applied, metadata (GPS…) stripped, at most 4000 px. */
async function normalise(b: Buffer) {
  try {
    return await sharp(b).rotate().resize({ width: 4000, height: 4000, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 90 }).toBuffer();
  } catch {
    throw badRequest("This image format isn't supported: send a JPEG, PNG or WebP photo.");
  }
}

/** AI zones for a page; throws an HttpError the user can read. The user's live login is the proof they are present. */
async function askAi(credential: string, page: Buffer): Promise<Zone[]> {
  // A reduced copy is enough to locate handwriting: fewer bytes leave the server.
  const meta = await sharp(page).metadata();
  const small = await sharp(page).resize({ width: 1400, withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
  const r = await fetch(`${ILVEN_AI}/internal/tasks/vision`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      app: APP_ID, secret: appSecret, userToken: credential, instructions: AI_INSTRUCTIONS,
      prompt: "Find every handwritten mark on this worksheet.", image: { mediaType: "image/jpeg", data: small.toString("base64") }, schema: AI_SCHEMA,
    }),
  });
  const d = (await r.json().catch(() => null)) as { output?: AiAnswer; error?: string; message?: string } | null;
  if (!r.ok || !d?.output) {
    const code = d?.error ?? "ai_error";
    const status = r.status === 429 ? 429 : code === "app_not_allowed" || code === "ai_disabled" ? 409 : r.status === 401 ? 401 : 502;
    throw new HttpError(status, code, d?.message ?? "The AI couldn't analyse this page.");
  }
  return aiZones(d.output, { width: meta.width ?? 1, height: meta.height ?? 1 });
}
async function localZones(page: Buffer): Promise<Zone[]> {
  const r = (await engine("/propose", page, "json")) as { zones: Zone[] };
  return r.zones.map((z) => ({ ...z, mode: z.mode === "color" ? "color" : "clear", source: "local" }));
}
/** AI when the user opted in and is here (a live login); else, or if the AI fails, the local model. */
async function propose(page: Buffer, who?: { sub: string; credential: string }) {
  if (who && (await settings.aiOptIn(who.sub))) {
    try { return { zones: await askAi(who.credential, page), source: "ai" as const }; } catch (e) {
      const why = e instanceof HttpError && e.status === 401 ? "your sign-in had expired" : e instanceof Error ? e.message : "it failed";
      return { zones: await localZones(page), source: "local" as const, message: `The AI couldn't help (${why}): zones from the local model. Try "Ask AI" again.` };
    }
  }
  return { zones: await localZones(page), source: "local" as const };
}

// Background work: one page at a time (the engine has 2 CPUs). The user's login is held in memory with the job only,
// for AI proposals right after the upload; it's never written anywhere.
interface Job { uid: string; pid: string; page: string; corners?: Pt[]; who?: { sub: string; credential: string } }
const jobs: Job[] = [];
let pumping = false;
function enqueue(j: Job) { jobs.push(j); void pump(); }
async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (jobs.length) {
      const j = jobs.shift()!;
      try { await processPage(j); } catch (e) {
        if (e instanceof NotFound) continue; // deleted meanwhile
        await store.updatePage(j.uid, j.pid, j.page, (pg) => { pg.status = "error"; pg.message = e instanceof Error ? e.message : "Processing failed"; }).catch(() => {});
      }
    }
  } finally { pumping = false; }
}
async function processPage(j: Job) {
  const step = (message: string) => store.updatePage(j.uid, j.pid, j.page, (pg) => { pg.status = "processing"; pg.message = message; });
  await step("Finding the page…");
  const photo = await store.getBlob(j.uid, j.pid, j.page, "photo");
  let corners = j.corners;
  let found = true;
  if (!corners) ({ corners, found } = (await engine("/corners", photo, "json")) as { corners: Pt[]; found: boolean });
  await step("Straightening…");
  const scan = (await engine(`/scan?corners=${encodeURIComponent(JSON.stringify(corners))}`, photo)) as { bytes: Buffer };
  await store.putBlob(j.uid, j.pid, j.page, "scan", scan.bytes);
  await store.putBlob(j.uid, j.pid, j.page, "result", null);
  await step("Finding the handwriting…");
  const p = await propose(scan.bytes, j.who);
  await store.updatePage(j.uid, j.pid, j.page, (pg) => {
    Object.assign(pg, { status: "review", corners, cornersFound: found, zones: p.zones, zonesSource: p.source });
    if (p.message) pg.message = p.message; else delete pg.message;
  });
}

const who = (c: Caller) => (c.kind === "identity" ? { sub: c.sub, credential: c.credential } : undefined);
const notBusy = (pg: Page) => { if (pg.status === "queued" || pg.status === "processing") throw new HttpError(409, "busy", "This page is still being processed."); };
async function pageOf(uid: string, pid: string, page: string) {
  const pg = (await store.get(uid, pid)).pages.find((x) => x.id === page);
  if (!pg) throw new NotFound("page");
  return pg;
}
const summary = (p: Project) => ({
  id: p.id, title: p.title, createdAt: p.createdAt, updatedAt: p.updatedAt, pages: p.pages.length,
  cleaned: p.pages.filter((x) => x.status === "cleaned").length, busy: p.pages.filter((x) => x.status === "queued" || x.status === "processing").length,
  cover: p.pages[0]?.id ?? null, expiresAt: new Date(Date.parse(p.updatedAt) + DRAFT_DAYS * 86_400_000).toISOString(),
});
const today = () => new Date().toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

web.get(`${A}/projects`, async (req) => {
  const c = await auth(req);
  const uid = store.uid(c.sub);
  return { projects: (await store.list(uid)).map(summary), usage: await store.usage(uid), quota: QUOTA, draftDays: DRAFT_DAYS };
});
web.post(`${A}/projects`, async (req, reply) => {
  const c = await auth(req);
  const { title } = z.object({ title: z.string().trim().min(1).max(200).optional() }).parse(req.body ?? {});
  return reply.status(201).send(await store.create(store.uid(c.sub), title ?? `Homework ${today()}`));
});
web.get(`${A}/projects/:pid`, async (req) => {
  const c = await auth(req);
  return store.get(store.uid(c.sub), ids(req.params).pid);
});
web.patch(`${A}/projects/:pid`, async (req) => {
  const c = await auth(req);
  const { title } = z.object({ title: z.string().trim().min(1).max(200) }).parse(req.body);
  return store.update(store.uid(c.sub), ids(req.params).pid, (p) => { p.title = title; return p; });
});
web.delete(`${A}/projects/:pid`, async (req, reply) => {
  const c = await auth(req);
  const uid = store.uid(c.sub);
  const { pid } = ids(req.params);
  await store.get(uid, pid);
  await store.remove(uid, pid);
  return reply.status(204).send();
});

/** A photo (request body) becomes a page; processing starts at once. */
web.post(`${A}/projects/:pid/pages`, async (req, reply) => {
  const c = await auth(req);
  const uid = store.uid(c.sub);
  const { pid } = ids(req.params);
  const pg = await store.addPage(uid, pid, await normalise(image(req.body)));
  enqueue({ uid, pid, page: pg.id, ...(who(c) ? { who: who(c) } : {}) });
  return reply.status(201).send(pg);
});
/** A photo from the vault becomes a page; its cleaned version will be added to that vault item. */
web.post(`${A}/projects/:pid/pages/from-vault`, async (req, reply) => {
  const c = await auth(req);
  const uid = store.uid(c.sub);
  const { pid } = ids(req.params);
  const { item } = z.object({ item: z.uuid() }).parse(req.body);
  await store.get(uid, pid);
  const it = (await (await vault(c, `/items/${item}`)).json()) as VaultItem;
  const cleaned = it.versions.some((v) => v.app === APP_ID && v.operation === "clean");
  const r = await vault(c, `/items/${item}/versions/${cleaned ? 1 : it.currentVersion}/content`);
  const pg = await store.addPage(uid, pid, await normalise(Buffer.from(await r.arrayBuffer())), { vaultItem: item });
  enqueue({ uid, pid, page: pg.id, ...(who(c) ? { who: who(c) } : {}) });
  return reply.status(201).send(pg);
});
web.get(`${A}/projects/:pid/pages/:page/:kind`, async (req, reply) => {
  const c = await auth(req);
  const { pid, page } = ids(req.params);
  const { kind } = z.object({ kind: z.enum(["photo", "scan", "result", "thumb"]) }).parse(req.params);
  const uid = store.uid(c.sub);
  let b: Buffer;
  if (kind === "thumb") {
    const pg = await pageOf(uid, pid, page);
    const best = pg.bytes.result ? "result" : pg.bytes.scan ? "scan" : "photo";
    b = await sharp(await store.getBlob(uid, pid, page, best)).resize({ width: 360, withoutEnlargement: true }).webp({ quality: 72 }).toBuffer();
    return sendBinary(reply, { type: "image/webp", bytes: b });
  }
  b = await store.getBlob(uid, pid, page, kind);
  return sendBinary(reply, { type: kind === "photo" ? "image/jpeg" : "image/png", bytes: b });
});
/** Straighten again with the user's corners; zones are proposed again for the new page. */
web.put(`${A}/projects/:pid/pages/:page/corners`, async (req) => {
  const c = await auth(req);
  const { pid, page } = ids(req.params);
  const { corners } = z.object({ corners: cornersSchema }).parse(req.body);
  const uid = store.uid(c.sub);
  const pg = await store.updatePage(uid, pid, page, (x) => { notBusy(x); x.status = "queued"; x.message = "Waiting…"; x.corners = corners as Pt[]; });
  enqueue({ uid, pid, page, corners: corners as Pt[], ...(who(c) ? { who: who(c) } : {}) });
  return pg;
});
/** Zones as the user left them (saved as they edit). A cleaned result no longer matches: it's dropped. */
web.put(`${A}/projects/:pid/pages/:page/zones`, async (req) => {
  const c = await auth(req);
  const { pid, page } = ids(req.params);
  const { zones } = z.object({ zones: zonesSchema }).parse(req.body);
  const uid = store.uid(c.sub);
  const pg = await store.updatePage(uid, pid, page, (x) => {
    notBusy(x);
    if (x.status === "error") throw new HttpError(409, "not_ready", "Straighten this page first.");
    x.zones = zones;
    if (x.status === "cleaned") { x.status = "review"; delete x.message; }
  });
  if (pg.bytes.result) await store.putBlob(uid, pid, page, "result", null);
  return pageOf(uid, pid, page);
});
/** New proposals now (the user is here): the AI if asked for (and allowed), else the local model. */
web.post(`${A}/projects/:pid/pages/:page/propose`, async (req, reply) => {
  const c = await auth(req);
  const { pid, page } = ids(req.params);
  const { ai } = z.object({ ai: z.boolean().default(false) }).parse(req.body ?? {});
  const uid = store.uid(c.sub);
  notBusy(await pageOf(uid, pid, page));
  if (ai && !(await settings.aiOptIn(c.sub))) return reply.status(403).send({ error: "ai_off", message: "Turn on AI in the settings first." });
  const scan = await store.getBlob(uid, pid, page, "scan");
  const zones = ai ? await askAi(c.credential, scan) : await localZones(scan);
  await store.putBlob(uid, pid, page, "result", null);
  return store.updatePage(uid, pid, page, (x) => { x.zones = zones; x.zonesSource = ai ? "ai" : "local"; x.status = "review"; delete x.message; });
});
web.post(`${A}/projects/:pid/pages/:page/clean`, async (req) => {
  const c = await auth(req);
  const { pid, page } = ids(req.params);
  const { zones } = z.object({ zones: zonesSchema.optional() }).parse(req.body ?? {});
  const uid = store.uid(c.sub);
  const pg = await pageOf(uid, pid, page);
  notBusy(pg);
  const zs = zones ?? pg.zones;
  const r = (await engine(`/clean?zones=${encodeURIComponent(engineZones(zs))}`, await store.getBlob(uid, pid, page, "scan"))) as { bytes: Buffer };
  await store.putBlob(uid, pid, page, "result", r.bytes);
  return store.updatePage(uid, pid, page, (x) => { x.zones = zs; x.status = "cleaned"; delete x.message; });
});
web.post(`${A}/projects/:pid/pages/:page/retry`, async (req) => {
  const c = await auth(req);
  const { pid, page } = ids(req.params);
  const uid = store.uid(c.sub);
  const pg = await store.updatePage(uid, pid, page, (x) => { notBusy(x); x.status = "queued"; x.message = "Waiting…"; });
  enqueue({ uid, pid, page, ...(pg.corners && pg.cornersFound === false ? {} : pg.corners ? { corners: pg.corners } : {}), ...(who(c) ? { who: who(c) } : {}) });
  return pg;
});
web.delete(`${A}/projects/:pid/pages/:page`, async (req, reply) => {
  const c = await auth(req);
  const { pid, page } = ids(req.params);
  await store.removePage(store.uid(c.sub), pid, page);
  return reply.status(204).send();
});
/** Move a page to another position. */
web.put(`${A}/projects/:pid/pages/:page/position`, async (req) => {
  const c = await auth(req);
  const { pid, page } = ids(req.params);
  const { index } = z.object({ index: z.number().int().min(0) }).parse(req.body);
  return store.update(store.uid(c.sub), pid, (p) => {
    const i = p.pages.findIndex((x) => x.id === page);
    if (i < 0) throw new NotFound("page");
    const [pg] = p.pages.splice(i, 1);
    p.pages.splice(Math.min(index, p.pages.length), 0, pg!);
    return p;
  });
});

/** The cleaned pages, in order, as one PDF to print (or just `?page=`). */
web.get(`${A}/projects/:pid/pdf`, async (req, reply) => {
  const c = await auth(req);
  const uid = store.uid(c.sub);
  const p = await store.get(uid, ids(req.params).pid);
  const { page } = z.object({ page: z.uuid().optional() }).parse(req.query);
  const done = p.pages.filter((x) => x.status === "cleaned" && x.bytes.result && (!page || x.id === page));
  if (!done.length) throw new HttpError(409, "nothing_cleaned", "No page is cleaned yet.");
  const parts: Buffer[] = [];
  for (const pg of done) {
    // JPEG inside the PDF either way; converting here keeps the request to the engine small.
    const jpg = await sharp(await store.getBlob(uid, p.id, pg.id, "result")).jpeg({ quality: 92 }).toBuffer();
    const n = Buffer.alloc(4);
    n.writeUInt32BE(jpg.length);
    parts.push(n, jpg);
  }
  const pdf = (await engine("/pdf-pages", Buffer.concat(parts))) as { type: string; bytes: Buffer };
  return sendBinary(reply, pdf);
});

/** Every page to the vault (the photo as v1, the cleaned page as its next version); then the draft is deleted. */
web.post(`${A}/projects/:pid/finish`, async (req) => {
  const c = await auth(req);
  const uid = store.uid(c.sub);
  const p = await store.get(uid, ids(req.params).pid);
  if (!p.pages.length) throw new HttpError(409, "empty", "This project has no pages.");
  const left = p.pages.filter((x) => x.status !== "cleaned");
  if (left.length) throw new HttpError(409, "not_cleaned", `${left.length} page${left.length > 1 ? "s aren't" : " isn't"} cleaned yet: clean or delete ${left.length > 1 ? "them" : "it"} first.`);
  const items: string[] = [];
  for (const [i, pg] of p.pages.entries()) {
    if (pg.savedTo) { items.push(pg.savedTo); continue; }
    let item = pg.vaultItem;
    if (!item) {
      const title = p.pages.length > 1 ? `${p.title} (page ${i + 1})` : p.title;
      const r = await vault(c, `/items?title=${encodeURIComponent(title)}&app=${APP_ID}`, { method: "POST", headers: { "content-type": "image/jpeg" }, body: new Uint8Array(await store.getBlob(uid, p.id, pg.id, "photo")) });
      item = ((await r.json()) as { id: string }).id;
      await store.updatePage(uid, p.id, pg.id, (x) => { x.vaultItem = item; });
    }
    await vault(c, `/items/${item}/versions?app=${APP_ID}&operation=clean&note=${encodeURIComponent(`${pg.zones.length} zone(s) cleaned`)}`, {
      method: "POST", headers: { "content-type": "image/png" }, body: new Uint8Array(await store.getBlob(uid, p.id, pg.id, "result")),
    });
    await store.updatePage(uid, p.id, pg.id, (x) => { x.savedTo = item; });
    items.push(item);
  }
  await store.remove(uid, p.id);
  return { saved: items.length, items };
});

// Pages interrupted by a restart are processed again (without AI: the user's login wasn't kept); old drafts expire.
void (async () => {
  for await (const { uid, project } of store.all()) {
    for (const pg of project.pages) if (pg.status === "queued" || pg.status === "processing") enqueue({ uid, pid: project.id, page: pg.id, ...(pg.corners && pg.cornersFound !== false ? { corners: pg.corners } : {}) });
  }
})().catch((e) => console.error("[homework-cleaner] resume failed", e));
async function sweep() {
  const cutoff = Date.now() - DRAFT_DAYS * 86_400_000;
  for await (const { uid, project, changed } of store.all()) if (changed.getTime() < cutoff) await store.remove(uid, project.id);
}
setInterval(() => void sweep().catch((e) => console.error("[homework-cleaner] sweep failed", e)), 3_600_000).unref();
void sweep().catch(() => {});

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
