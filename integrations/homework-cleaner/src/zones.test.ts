import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aiZones } from "./zones.ts";
import { Settings } from "./settings.ts";

test("AI boxes become padded zones in page fractions; coloured marks over print erase by colour; black ones are flagged", () => {
  const z = aiZones({ zones: [
    { x0: 100, y0: 200, x1: 500, y1: 230, kind: "answer", ink: "black", overPrint: false },
    { x0: 300, y0: 400, x1: 380, y1: 430, kind: "teacher", ink: "green", overPrint: true },
    { x0: 600, y0: 400, x1: 650, y1: 420, kind: "teacher", ink: "black", overPrint: true },
    { x0: 990, y0: 990, x1: 1000, y1: 1000, kind: "other", ink: "pencil", overPrint: false },
    { x0: 10, y0: 10, x1: 11, y1: 11, kind: "other", ink: "pencil", overPrint: false },
  ] }, { width: 1654, height: 2339 });
  assert.equal(z.length, 4, "a 1-unit box is dropped");
  assert.ok(z[0]!.x < 0.1 && z[0]!.x > 0.09 && z[0]!.w > 0.4, "padded");
  assert.equal(z[0]!.mode, "clear");
  assert.equal(z[1]!.mode, "color");
  assert.equal(z[2]!.mode, "clear");
  assert.equal(z[2]!.review, true);
  assert.ok(z[3]!.x + z[3]!.w <= 1 && z[3]!.y + z[3]!.h <= 1, "clipped to the page");
});

test("settings: AI off unless turned on, per user, persisted without naming users", async () => {
  const file = join(await mkdtemp(join(tmpdir(), "hwc-")), "settings.json");
  const s = new Settings(file, "k".repeat(64));
  assert.equal(await s.aiOptIn("alice"), false);
  await s.setAiOptIn("alice", true);
  assert.equal(await s.aiOptIn("alice"), true);
  assert.equal(await s.aiOptIn("bob"), false);
  const again = new Settings(file, "k".repeat(64));
  assert.equal(await again.aiOptIn("alice"), true);
  const { readFile } = await import("node:fs/promises");
  assert.doesNotMatch(await readFile(file, "utf8"), /alice/);
  await again.setAiOptIn("alice", false);
  assert.equal(await new Settings(file, "k".repeat(64)).aiOptIn("alice"), false);
});
