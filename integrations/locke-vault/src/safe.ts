import { createHash, createHmac, randomUUID, X509Certificate } from "node:crypto";
import { request } from "node:https";
import { badRequest, HttpError, type Caller, type Db, type Sealer } from "@ilven/common";
import { userKey, type UserKey } from "./crypto.ts";
import { trashItem, versionContent, type VaultCtx } from "./vault.ts";

/**
 * The safe (Vraicrypt): a partner store with a much higher level of security than the vault. Each user connects their
 * own "service" of the safe (its token, receipt key and CA, from the safe's vraicrypt.json and vraicrypt-ca.crt), so each
 * user's files go to their own folder and volume. The vault can only send: it never reads anything back, and it doesn't
 * know which volume the files land in. A file counts as stored once its receipt (HMAC-SHA256 of its SHA-256 under the
 * receipt key) appears in the safe's receipt list, which happens when the safe's volume is opened.
 *
 * - Only safe addresses allowed by the server (`VAULT_SAFE_URLS`) can be used: a user can't point the vault elsewhere.
 * - The connection is encrypted with the user's vault key; the token is never logged or returned.
 * - Postgres keeps, per sent version, only the receipt (keyed, so it says nothing without the receipt key), size and
 *   dates; the file's SHA-256 and name are sealed.
 * - TLS trusts only the safe's own CA.
 */
export interface SafeConfig { url: string; token: string; receiptKey: string; ca: string; name?: string; connectedAt: string }
type SafeRes = { status: number; body: unknown };
/** One HTTP request to the safe; injectable for tests. */
export type SafeTransport = (cfg: SafeConfig, method: "GET" | "PUT", path: string, headers: Record<string, string>, body?: Buffer) => Promise<SafeRes>;

const SETTING = "safe";
const aadSetting = (sub: string) => `setting:${sub}:${SETTING}`;
const aadSend = (sub: string, id: string) => `safe:${sub}:${id}`;

export const receiptOf = (receiptKeyHex: string, sha256Hex: string) => createHmac("sha256", Buffer.from(receiptKeyHex, "hex")).update(sha256Hex).digest("hex");

/** The allowed safe addresses (origins), from `VAULT_SAFE_URLS` (space or comma separated). Empty: no safe offered. */
export function allowedOrigins(raw: string): string[] {
  return raw.split(/[\s,]+/).filter(Boolean).map((u) => {
    const x = new URL(u);
    if (x.protocol !== "https:") throw new Error(`VAULT_SAFE_URLS: ${u} is not https`);
    return x.origin;
  });
}

const str = (o: Record<string, unknown>, ...keys: string[]) => {
  for (const k of keys) if (typeof o[k] === "string" && (o[k] as string).trim()) return (o[k] as string).trim();
  return undefined;
};

/**
 * Reads the safe's vraicrypt.json (key names vary a little between versions: read leniently) and its CA certificate.
 * Throws a readable error naming what's missing.
 */
export function parseSafeConfig(json: unknown, caPem: string | undefined, allowed: string[]): Omit<SafeConfig, "connectedAt"> {
  if (!json || typeof json !== "object" || Array.isArray(json)) throw badRequest("vraicrypt.json isn't a JSON object");
  const o = json as Record<string, unknown>;
  let url = str(o, "url", "endpoint", "base_url", "baseUrl", "server", "upload_url", "uploadUrl", "put_url");
  if (!url) {
    const host = str(o, "host", "address");
    const port = typeof o.port === "number" || typeof o.port === "string" ? String(o.port) : undefined;
    if (host) url = `https://${host}${port ? `:${port}` : ""}`;
  }
  const token = str(o, "token", "access_token", "bearer");
  const receiptKey = str(o, "receipt_key", "receiptKey");
  const inlineCa = str(o, "ca", "ca_pem", "ca_cert", "cacert", "ca_crt");
  const ca = caPem?.trim() || (inlineCa?.includes("BEGIN CERTIFICATE") ? inlineCa : undefined);
  const missing = [!url && "the safe's address", !token && "the token", !receiptKey && "the receipt key", !ca && "the CA certificate (vraicrypt-ca.crt)"].filter(Boolean);
  if (missing.length) throw badRequest(`Missing ${missing.join(", ")}.`);
  let origin: string;
  try {
    const u = new URL(url!);
    if (u.protocol !== "https:") throw new Error();
    origin = u.origin;
  } catch {
    throw badRequest("The safe's address must be an https:// address.");
  }
  if (!allowed.includes(origin)) throw badRequest(`This server doesn't allow sending to ${origin}. Allowed: ${allowed.join(", ") || "none"}.`);
  if (!/^[0-9a-fA-F]{32,256}$/.test(receiptKey!) || receiptKey!.length % 2) throw badRequest("The receipt key should be hexadecimal.");
  if (token!.length > 2000 || /\s/.test(token!)) throw badRequest("The token doesn't look right.");
  try { new X509Certificate(ca!); } catch { throw badRequest("The CA certificate isn't a valid PEM certificate."); }
  const name = str(o, "name", "service", "service_name");
  return { url: origin, token: token!, receiptKey: receiptKey!.toLowerCase(), ca: ca!, ...(name ? { name: name.slice(0, 100) } : {}) };
}

/** HTTPS to the safe, trusting only its CA. Answers are small JSON; anything else is cut at 4 MB. */
export const httpsTransport: SafeTransport = (cfg, method, path, headers, body) =>
  new Promise((resolve, reject) => {
    const u = new URL(path, cfg.url);
    const req = request(
      { hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, method, ca: cfg.ca, headers: { ...headers, ...(body ? { "content-length": String(body.length) } : {}) }, timeout: 120_000 },
      (res) => {
        const chunks: Buffer[] = [];
        let n = 0;
        res.on("data", (c: Buffer) => { n += c.length; if (n <= 4 * 1024 * 1024) chunks.push(c); else res.destroy(); });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown = text;
          try { parsed = JSON.parse(text); } catch { /* not JSON */ }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(body);
  });

const REFUSED: Record<number, [number, string, string]> = {
  400: [502, "safe_refused", "The safe refused the request (HTTP 400)."],
  401: [409, "safe_token", "The safe refused the token. In the safe, use \"New token\" for this service, then connect again here with the new vraicrypt.json."],
  403: [409, "safe_address", "The safe refuses connections from this server's address. In the safe, add the address the vault connects from to the service."],
  413: [413, "safe_too_large", "The safe refuses a file this large."],
  422: [502, "safe_checksum", "The file arrived damaged at the safe. Send it again."],
  429: [429, "safe_locked", "The safe blocked this connection after too many attempts. Try again in 15 minutes."],
  507: [507, "safe_full", "The safe has no space left."],
};
const refused = (status: number) => {
  const r = REFUSED[status] ?? [502, "safe_error", `The safe answered with an error (HTTP ${status}).`];
  return new HttpError(r[0], r[1], r[2]);
};

export class Safe {
  constructor(
    private readonly ctx: VaultCtx,
    private readonly db: Db,
    private readonly master: Sealer,
    readonly allowed: string[],
    private readonly transport: SafeTransport = httpsTransport,
  ) {}

  get available() { return this.allowed.length > 0; }
  private need() { if (!this.available) throw new HttpError(404, "not_found", "No safe is set up on this server"); }

  private async load(sub: string, key?: UserKey): Promise<SafeConfig | null> {
    const { rows } = await this.db.query<{ sealed: string }>("SELECT sealed FROM user_settings WHERE owner_sub = $1 AND name = $2", [sub, SETTING]);
    if (!rows[0]) return null;
    const k = key ?? (await userKey(this.db, this.master, sub));
    return k.openJson<SafeConfig>(rows[0].sealed, aadSetting(sub));
  }

  private async call(cfg: SafeConfig, method: "GET" | "PUT", path: string, headers: Record<string, string> = {}, body?: Buffer) {
    try {
      return await this.transport(cfg, method, path, { authorization: `Bearer ${cfg.token}`, ...headers }, body);
    } catch (e) {
      const m = e instanceof Error ? e.message : "";
      if (/certificate|self.signed|CERT|altname/i.test(m)) throw new HttpError(502, "safe_tls", "The safe's certificate doesn't match the CA certificate you gave.");
      throw new HttpError(503, "safe_unavailable", "The safe is not reachable.");
    }
  }

  /** Every receipt the safe has for this service (files stored in a volume). */
  private async receipts(cfg: SafeConfig) {
    const all = new Set<string>();
    let after: unknown = 0;
    for (let page = 0; page < 2000; page++) {
      const r = await this.call(cfg, "GET", `/receipts?after=${encodeURIComponent(String(after))}`);
      if (r.status !== 200) throw refused(r.status);
      const b = r.body as { items?: unknown[]; next?: unknown; done?: boolean };
      for (const it of b.items ?? []) {
        if (typeof it === "string") all.add(it.toLowerCase());
        else if (it && typeof it === "object") for (const v of Object.values(it)) if (typeof v === "string" && /^[0-9a-f]{64}$/i.test(v)) all.add(v.toLowerCase());
      }
      if (b.done !== false || b.next === undefined || b.next === after) break;
      after = b.next;
    }
    return all;
  }

  async status(caller: Caller) {
    if (!this.available) return { available: false as const };
    const cfg = await this.load(caller.sub);
    const { rows } = await this.db.query<{ pending: string; filed: string }>(
      "SELECT count(*) FILTER (WHERE filed_at IS NULL) AS pending, count(*) FILTER (WHERE filed_at IS NOT NULL) AS filed FROM safe_sends WHERE owner_sub = $1",
      [caller.sub],
    );
    return {
      available: true as const,
      allowed: this.allowed,
      connected: !!cfg,
      ...(cfg ? { url: cfg.url, name: cfg.name ?? null, connectedAt: cfg.connectedAt } : {}),
      waiting: Number(rows[0]!.pending),
      stored: Number(rows[0]!.filed),
    };
  }

  /** Connect (or reconnect with a new token): checked against the safe before it's kept. */
  async connect(caller: Caller, json: unknown, caPem?: string) {
    this.need();
    const cfg: SafeConfig = { ...parseSafeConfig(json, caPem, this.allowed), connectedAt: new Date().toISOString() };
    const r = await this.call(cfg, "GET", "/receipts?after=0");
    if (r.status !== 200) throw refused(r.status);
    const key = await userKey(this.db, this.master, caller.sub);
    await this.db.query(
      "INSERT INTO user_settings (owner_sub, name, sealed) VALUES ($1, $2, $3) ON CONFLICT (owner_sub, name) DO UPDATE SET sealed = EXCLUDED.sealed",
      [caller.sub, SETTING, key.sealJson(cfg, aadSetting(caller.sub))],
    );
    // Another service (another receipt key): receipts of files sent before are computed again, so they can still be matched.
    const { rows } = await this.db.query<{ id: string; sealed: string }>("SELECT id, sealed FROM safe_sends WHERE owner_sub = $1 AND filed_at IS NULL", [caller.sub]);
    for (const s of rows) {
      const { sha256 } = key.openJson<{ sha256: string }>(s.sealed, aadSend(caller.sub, s.id));
      await this.db.query("UPDATE safe_sends SET receipt = $2 WHERE id = $1", [s.id, receiptOf(cfg.receiptKey, sha256)]);
    }
    await this.check(caller.sub).catch(() => {});
    return this.status(caller);
  }

  async disconnect(caller: Caller) {
    this.need();
    await this.db.query("DELETE FROM user_settings WHERE owner_sub = $1 AND name = $2", [caller.sub, SETTING]);
    return this.status(caller);
  }

  /** Sends one version (latest by default). Sending the same file again makes no duplicate in the safe. */
  async send(caller: Caller, itemId: string, opts: { version?: number; trashWhenStored?: boolean }) {
    this.need();
    const key = await userKey(this.db, this.master, caller.sub);
    const cfg = await this.load(caller.sub, key);
    if (!cfg) throw new HttpError(409, "safe_not_connected", "Connect your safe first (Settings › Safe).");
    const v = await versionContent(this.ctx, caller, itemId, opts.version);
    const sha256 = createHash("sha256").update(v.bytes).digest("hex");
    const created = v.item.versions.find((x) => x.n === v.n)?.createdAt;
    const mtime = created ? new Date(created).getTime() : Date.now();
    const put = () => this.call(cfg, "PUT", `/put?name=${encodeURIComponent(v.name)}&mtime=${mtime}`, { "x-sha256": sha256, "content-type": "application/octet-stream" }, v.bytes);
    let r = await put();
    if (r.status === 422) r = await put(); // damaged on the way: once more
    if (r.status !== 200 && r.status !== 201) throw refused(r.status);
    const got = (r.body as { sha256?: string } | null)?.sha256;
    if (got && got.toLowerCase() !== sha256) throw new HttpError(502, "safe_checksum", "The safe acknowledged a different file. Send it again.");
    const id = randomUUID();
    const { rows } = await this.db.query<{ id: string }>(
      `INSERT INTO safe_sends (id, owner_sub, item_id, version, receipt, sealed, size, trash_when_stored)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (owner_sub, item_id, version) DO UPDATE SET trash_when_stored = EXCLUDED.trash_when_stored, sent_at = now()
       RETURNING id`,
      [id, caller.sub, itemId, v.n, receiptOf(cfg.receiptKey, sha256), key.sealJson({ sha256, name: v.name }, aadSend(caller.sub, id)), v.bytes.length, opts.trashWhenStored === true],
    );
    if (rows[0]!.id !== id) {
      // Sent before: its sealed row stays (bound to its own id); the receipt follows the current service.
      await this.db.query("UPDATE safe_sends SET receipt = $2 WHERE id = $1", [rows[0]!.id, receiptOf(cfg.receiptKey, sha256)]);
    }
    const stored = await this.check(caller.sub).catch(() => null);
    return { item: itemId, version: v.n, sent: true, stored: stored?.storedNow.includes(`${itemId}:${v.n}`) ?? false };
  }

  /**
   * Marks the user's sent files whose receipt the safe now lists as stored; items the user asked to remove once stored
   * are trashed from the vault (the safe has them).
   */
  async check(sub: string) {
    const { rows: pending } = await this.db.query<{ id: string; item_id: string; version: number; receipt: string }>(
      "SELECT id, item_id, version, receipt FROM safe_sends WHERE owner_sub = $1 AND filed_at IS NULL", [sub]);
    if (!pending.length) return { storedNow: [] as string[] };
    const cfg = await this.load(sub);
    if (!cfg) return { storedNow: [] as string[] };
    const have = await this.receipts(cfg);
    const done = pending.filter((p) => have.has(p.receipt));
    if (!done.length) return { storedNow: [] as string[] };
    const { rows } = await this.db.query<{ item_id: string; version: number; trash_when_stored: boolean }>(
      "UPDATE safe_sends SET filed_at = now() WHERE id = ANY($1::uuid[]) AND filed_at IS NULL RETURNING item_id, version, trash_when_stored",
      [done.map((d) => d.id)],
    );
    for (const item of new Set(rows.filter((r) => r.trash_when_stored).map((r) => r.item_id))) {
      await trashItem(this.ctx, { kind: "apiKey", sub, userId: "", credential: "" }, item).catch(() => {});
    }
    return { storedNow: rows.map((r) => `${r.item_id}:${r.version}`) };
  }

  /** Background: users with files waiting for their receipt. */
  async checkAll() {
    const { rows } = await this.db.query<{ owner_sub: string }>("SELECT DISTINCT owner_sub FROM safe_sends WHERE filed_at IS NULL");
    for (const r of rows) {
      try { await this.check(r.owner_sub); } catch (e) { console.warn(JSON.stringify({ msg: "safe receipts check failed", error: e instanceof HttpError ? e.code : "error" })); }
    }
  }
}
