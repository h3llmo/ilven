import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NotFound, QuotaError, Store } from "./store.ts";

const key = "ab".repeat(32);

test("projects are encrypted, named by no one, and only open for their own user", async () => {
  const root = await mkdtemp(join(tmpdir(), "hwc-"));
  const s = new Store(root, key, 10_000);
  const alice = s.uid("alice-sub"), bob = s.uid("bob-sub");
  const p = await s.create(alice, "Maths sheet 3");
  const pg = await s.addPage(alice, p.id, Buffer.from("PHOTO-BYTES-alice"));
  await s.putBlob(alice, p.id, pg.id, "scan", Buffer.from("SCAN-BYTES"));
  await s.updatePage(alice, p.id, pg.id, (x) => { x.status = "review"; x.zones = [{ x: 0.1, y: 0.1, w: 0.2, h: 0.05, mode: "clear" }]; });

  // Nothing readable on disk: no sub, no title, no image bytes.
  const users = await readdir(root);
  assert.deepEqual(users, [alice]);
  assert.ok(!users[0]!.includes("alice"));
  for (const f of await readdir(join(root, alice, p.id))) {
    const b = (await readFile(join(root, alice, p.id, f))).toString("latin1");
    assert.ok(!b.includes("Maths") && !b.includes("PHOTO-BYTES") && !b.includes("SCAN-BYTES"), f);
  }
  // Round trip.
  const back = await s.get(alice, p.id);
  assert.equal(back.title, "Maths sheet 3");
  assert.equal(back.pages[0]!.status, "review");
  assert.equal((await s.getBlob(alice, p.id, pg.id, "scan")).toString(), "SCAN-BYTES");
  // Another user can't list or open it, even knowing the ids.
  assert.deepEqual(await s.list(bob), []);
  await assert.rejects(s.get(bob, p.id), NotFound);
  await assert.rejects(s.getBlob(bob, p.id, pg.id, "photo"), NotFound);
  // Files are bound to their page and kind: a swapped file doesn't open.
  await rename(join(root, alice, p.id, `${pg.id}.scan`), join(root, alice, p.id, `${pg.id}.result`));
  await assert.rejects(s.getBlob(alice, p.id, pg.id, "result"));
  // Ids are checked: no path tricks.
  await assert.rejects(s.get(alice, "../x"), NotFound);
});

test("quota counts every image; removing a page or project frees it", async () => {
  const s = new Store(await mkdtemp(join(tmpdir(), "hwc-")), key, 100);
  const u = s.uid("u");
  const p = await s.create(u, "P");
  const a = await s.addPage(u, p.id, Buffer.alloc(60));
  await assert.rejects(s.addPage(u, p.id, Buffer.alloc(50)), QuotaError);
  await assert.rejects(s.putBlob(u, p.id, a.id, "scan", Buffer.alloc(50)), QuotaError);
  assert.equal(await s.usage(u), 60);
  await s.removePage(u, p.id, a.id);
  assert.equal(await s.usage(u), 0);
  await s.addPage(u, p.id, Buffer.alloc(90));
  await s.remove(u, p.id);
  assert.deepEqual(await s.list(u), []);
});

test("concurrent changes to a project don't lose each other", async () => {
  const s = new Store(await mkdtemp(join(tmpdir(), "hwc-")), key, 1e6);
  const u = s.uid("u");
  const p = await s.create(u, "P");
  await Promise.all(Array.from({ length: 8 }, (_, i) => s.addPage(u, p.id, Buffer.from(`photo ${i}`))));
  assert.equal((await s.get(u, p.id)).pages.length, 8);
});
