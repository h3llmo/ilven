import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HttpError } from "@ilven/common";
import type { Zone } from "./zones.ts";

/**
 * Projects: each user's drafts (a set of photographed pages being cleaned), kept until finished or left untouched for
 * the retention period. Everything is encrypted with AES-256-GCM under a per-user key derived from the app's data key;
 * directories are named by an HMAC of the user's sub, so the volume names no one and holds no readable page or title.
 * Each file is bound (AAD) to its user, project, page and kind, so files can't be swapped between users or pages.
 */
export type PageStatus = "queued" | "processing" | "review" | "cleaned" | "error";
export type BlobKind = "photo" | "scan" | "result";
export interface Page {
  id: string;
  addedAt: string;
  status: PageStatus;
  /** What the server is doing (processing) or what went wrong (error); a note for the user otherwise. */
  message?: string;
  corners?: [number, number][];
  cornersFound?: boolean;
  zones: Zone[];
  zonesSource?: "ai" | "local" | "user";
  /** The vault item the photo came from: the cleaned page becomes a version of it. */
  vaultItem?: string;
  /** Set once saved to the vault when finishing (so a finish that failed halfway never saves a page twice). */
  savedTo?: string;
  bytes: Partial<Record<BlobKind, number>>;
}
export interface Project { id: string; title: string; createdAt: string; updatedAt: string; pages: Page[] }

export class QuotaError extends HttpError { constructor(m: string) { super(409, "quota_exceeded", m); } }
export class NotFound extends HttpError { constructor(what: string) { super(404, "not_found", `No such ${what}`); } }

const ID = /^[0-9a-f-]{36}$/;

export class Store {
  private master: Buffer;
  private locks = new Map<string, Promise<unknown>>();
  constructor(private root: string, hexKey: string, private quota: number) {
    this.master = createHmac("sha256", Buffer.from(hexKey, "hex")).update("homework-cleaner/data/v1").digest();
  }

  /** The user's opaque directory name. */
  uid(sub: string) { return createHmac("sha256", this.master).update(`user|${sub}`).digest("hex").slice(0, 32); }
  private key(uid: string) { return createHmac("sha256", this.master).update(`key|${uid}`).digest(); }
  private dir(uid: string, pid?: string) {
    if (!/^[0-9a-f]{32}$/.test(uid) || (pid !== undefined && !ID.test(pid))) throw new NotFound("project");
    return pid ? join(this.root, uid, pid) : join(this.root, uid);
  }
  private seal(uid: string, aad: string, data: Buffer) {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key(uid), iv);
    c.setAAD(Buffer.from(`${uid}|${aad}`));
    const ct = Buffer.concat([c.update(data), c.final()]);
    return Buffer.concat([Buffer.from([1]), iv, c.getAuthTag(), ct]);
  }
  private open(uid: string, aad: string, b: Buffer) {
    if (b[0] !== 1 || b.length < 29) throw new Error("bad file");
    const d = createDecipheriv("aes-256-gcm", this.key(uid), b.subarray(1, 13));
    d.setAAD(Buffer.from(`${uid}|${aad}`));
    d.setAuthTag(b.subarray(13, 29));
    return Buffer.concat([d.update(b.subarray(29)), d.final()]);
  }
  private async write(file: string, data: Buffer) {
    const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmp, data, { mode: 0o600 });
    await rename(tmp, file);
  }
  /** One change at a time per user (meta read-modify-write, quota). */
  private lock<T>(uid: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(uid) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    this.locks.set(uid, tail);
    void tail.then(() => { if (this.locks.get(uid) === tail) this.locks.delete(uid); });
    return run;
  }

  private async readMeta(uid: string, pid: string): Promise<Project> {
    let b: Buffer;
    try { b = await readFile(join(this.dir(uid, pid), "project")); } catch { throw new NotFound("project"); }
    return JSON.parse(this.open(uid, `${pid}|meta`, b).toString("utf8")) as Project;
  }
  private async writeMeta(uid: string, p: Project) {
    p.updatedAt = new Date().toISOString();
    await this.write(join(this.dir(uid, p.id), "project"), this.seal(uid, `${p.id}|meta`, Buffer.from(JSON.stringify(p))));
  }

  async list(uid: string): Promise<Project[]> {
    let ids: string[] = [];
    try { ids = (await readdir(this.dir(uid))).filter((d) => ID.test(d)); } catch { return []; }
    const out: Project[] = [];
    for (const id of ids) { try { out.push(await this.readMeta(uid, id)); } catch { /* half-written or foreign: skip */ } }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  get(uid: string, pid: string) { return this.readMeta(uid, pid); }

  create(uid: string, title: string) {
    return this.lock(uid, async () => {
      const now = new Date().toISOString();
      const p: Project = { id: randomUUID(), title, createdAt: now, updatedAt: now, pages: [] };
      await mkdir(this.dir(uid, p.id), { recursive: true, mode: 0o700 });
      await this.writeMeta(uid, p);
      return p;
    });
  }
  /** Change a project's metadata; `fn` may throw NotFound to abort. */
  update<T>(uid: string, pid: string, fn: (p: Project) => T): Promise<T> {
    return this.lock(uid, async () => {
      const p = await this.readMeta(uid, pid);
      const r = fn(p);
      await this.writeMeta(uid, p);
      return r;
    });
  }
  updatePage(uid: string, pid: string, pageId: string, fn: (pg: Page) => void) {
    return this.update(uid, pid, (p) => {
      const pg = p.pages.find((x) => x.id === pageId);
      if (!pg) throw new NotFound("page");
      fn(pg);
      return pg;
    });
  }
  remove(uid: string, pid: string) {
    return this.lock(uid, async () => { await rm(this.dir(uid, pid), { recursive: true, force: true }); });
  }

  async usage(uid: string) {
    let total = 0;
    for (const p of await this.list(uid)) for (const pg of p.pages) for (const n of Object.values(pg.bytes)) total += n ?? 0;
    return total;
  }

  addPage(uid: string, pid: string, photo: Buffer, extra: Partial<Page> = {}) {
    return this.lock(uid, async () => {
      const p = await this.readMeta(uid, pid);
      if ((await this.usageUnlocked(uid)) + photo.length > this.quota) throw new QuotaError("Your drafts are full: finish or delete a project first.");
      const pg: Page = { id: randomUUID(), addedAt: new Date().toISOString(), status: "queued", zones: [], bytes: {}, ...extra };
      await this.write(join(this.dir(uid, pid), `${pg.id}.photo`), this.seal(uid, `${pid}|${pg.id}|photo`, photo));
      pg.bytes.photo = photo.length;
      p.pages.push(pg);
      await this.writeMeta(uid, p);
      return pg;
    });
  }
  private usageUnlocked(uid: string) { return this.usage(uid); }

  /** Store (or with null, drop) one of a page's images. */
  putBlob(uid: string, pid: string, pageId: string, kind: BlobKind, data: Buffer | null) {
    return this.lock(uid, async () => {
      const p = await this.readMeta(uid, pid);
      const pg = p.pages.find((x) => x.id === pageId);
      if (!pg) throw new NotFound("page");
      const file = join(this.dir(uid, pid), `${pageId}.${kind}`);
      if (data) {
        if ((await this.usageUnlocked(uid)) - (pg.bytes[kind] ?? 0) + data.length > this.quota) throw new QuotaError("Your drafts are full: finish or delete a project first.");
        await this.write(file, this.seal(uid, `${pid}|${pageId}|${kind}`, data));
        pg.bytes[kind] = data.length;
      } else {
        await rm(file, { force: true });
        delete pg.bytes[kind];
      }
      await this.writeMeta(uid, p);
    });
  }
  async getBlob(uid: string, pid: string, pageId: string, kind: BlobKind) {
    if (!ID.test(pageId)) throw new NotFound("page");
    let b: Buffer;
    try { b = await readFile(join(this.dir(uid, pid), `${pageId}.${kind}`)); } catch { throw new NotFound(kind); }
    return this.open(uid, `${pid}|${pageId}|${kind}`, b);
  }
  removePage(uid: string, pid: string, pageId: string) {
    return this.lock(uid, async () => {
      const p = await this.readMeta(uid, pid);
      const i = p.pages.findIndex((x) => x.id === pageId);
      if (i < 0) throw new NotFound("page");
      p.pages.splice(i, 1);
      for (const k of ["photo", "scan", "result"]) await rm(join(this.dir(uid, pid), `${pageId}.${k}`), { force: true });
      await this.writeMeta(uid, p);
    });
  }

  /** Every project on the volume (startup: resume interrupted work; sweep: expire old drafts). */
  async *all(): AsyncGenerator<{ uid: string; project: Project; changed: Date }> {
    let users: string[] = [];
    try { users = (await readdir(this.root)).filter((d) => /^[0-9a-f]{32}$/.test(d)); } catch { return; }
    for (const uid of users) {
      for (const project of await this.list(uid)) {
        const changed = (await stat(join(this.dir(uid, project.id), "project")).catch(() => null))?.mtime ?? new Date(project.updatedAt);
        yield { uid, project, changed };
      }
    }
  }
}
