import { createHmac } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Each user's choices (only: AI proposals on or off). Users are keyed by an HMAC of their sub, so the file names no one.
 * Off unless the user turned it on.
 */
export class Settings {
  private cache: Record<string, { ai: boolean }> | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private file: string, private key: string) {}
  private id(sub: string) { return createHmac("sha256", this.key).update(`homework-cleaner/user|${sub}`).digest("hex").slice(0, 32); }
  private async load() {
    if (!this.cache) {
      try { this.cache = JSON.parse(await readFile(this.file, "utf8")) as Record<string, { ai: boolean }>; } catch { this.cache = {}; }
    }
    return this.cache;
  }
  async aiOptIn(sub: string) { return (await this.load())[this.id(sub)]?.ai === true; }
  async setAiOptIn(sub: string, on: boolean) {
    const run = this.chain.then(async () => {
      const all = await this.load();
      if (on) all[this.id(sub)] = { ai: true }; else delete all[this.id(sub)];
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, JSON.stringify(all), { mode: 0o600 });
      await rename(tmp, this.file);
    });
    this.chain = run.catch(() => {});
    return run;
  }
}
