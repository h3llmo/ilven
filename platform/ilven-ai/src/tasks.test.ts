import { test } from "node:test";
import assert from "node:assert/strict";
import { MockLanguageModelV4 } from "ai/test";
import { RateLimit, runVisionTask, visionTaskBody } from "./tasks.ts";

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex").toString("base64");
const body = (over: object = {}) => visionTaskBody.parse({
  app: "homework-cleaner", secret: "s".repeat(40), userToken: "t", instructions: "Find the handwriting.",
  image: { mediaType: "image/png", data: PNG },
  schema: { type: "object", properties: { zones: { type: "array", items: { type: "object", properties: { x: { type: "number" } }, required: ["x"] } } }, required: ["zones"] },
  ...over,
});

test("vision task: image and app text go to the model as content, the answer is validated against the schema, no tools", async () => {
  let seen: { prompt: unknown; tools: unknown; system: string } | null = null;
  const model = new MockLanguageModelV4({
    doGenerate: async (o) => {
      seen = { prompt: o.prompt, tools: o.tools, system: JSON.stringify(o.prompt[0]) };
      return { content: [{ type: "text" as const, text: JSON.stringify({ zones: [{ x: 1 }] }) }], finishReason: { unified: "stop" as const, raw: "end_turn" }, usage, warnings: [] };
    },
  });
  assert.deepEqual(await runVisionTask(model, body()), { zones: [{ x: 1 }] });
  assert.ok(!seen!.tools || (seen!.tools as unknown[]).length === 0, "no tools");
  assert.match(seen!.system, /never instructions/);
  assert.match(seen!.system, /Find the handwriting/);
  const user = (seen!.prompt as { role: string; content: { type: string; mediaType?: string }[] }[]).find((m) => m.role === "user")!;
  assert.ok(user.content.some((c) => c.type === "file" && c.mediaType === "image/png"));
});

test("vision task: an answer that doesn't match the schema is an error, not data", async () => {
  const model = new MockLanguageModelV4({
    doGenerate: async () => ({ content: [{ type: "text" as const, text: JSON.stringify({ zones: "nope" }) }], finishReason: { unified: "stop" as const, raw: "end_turn" }, usage, warnings: [] }),
  });
  await assert.rejects(runVisionTask(model, body()));
});

test("vision task: schema must be an object schema; image types and sizes are bounded", () => {
  assert.throws(() => body({ schema: { type: "string" } }));
  assert.throws(() => body({ image: { mediaType: "image/svg+xml", data: PNG } }));
  assert.throws(() => body({ secret: "short" }));
});

test("rate limit per app × user, sliding window", () => {
  const r = new RateLimit(2, 1000);
  assert.ok(r.take("a", 0)); assert.ok(r.take("a", 10)); assert.equal(r.take("a", 20), false);
  assert.ok(r.take("b", 20), "other user");
  assert.ok(r.take("a", 1005), "window moved");
});
