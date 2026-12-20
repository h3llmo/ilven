import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { allowedOrigins, httpsTransport, parseSafeConfig, receiptOf, type SafeConfig } from "./safe.ts";

const td = (f: string) => readFileSync(new URL(`./testdata/${f}`, import.meta.url), "utf8");
const CA = td("test-ca.crt");
const KEY = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
const allowed = allowedOrigins("https://192.168.1.14:8091, https://127.0.0.1:1");

test("receipt: HMAC-SHA256 under the receipt key's bytes, of the SHA-256 in hex (same as the safe's reference)", () => {
  const sha = createHash("sha256").update("photo").digest("hex");
  assert.equal(sha, "55c64d0fcd6f9d5f7c828093857e3fdfda68478bb4e9bd24d481ef391c7804e8");
  // Reference value computed with Python: hmac.new(bytes.fromhex(key), sha.encode(), sha256).hexdigest()
  assert.equal(receiptOf(KEY, sha), "b7702bfc0941c23071acda4631b3547b5c076d91f9a5378fdf1e94daf59228b0");
});

test("connection file: read leniently, only allowed https addresses, everything required, CA checked", () => {
  const c = parseSafeConfig({ url: "https://192.168.1.14:8091/put", token: "tok_123", receipt_key: KEY.toUpperCase(), name: "Locke" }, CA, allowed);
  assert.deepEqual({ ...c, ca: c.ca.slice(0, 27) }, { url: "https://192.168.1.14:8091", token: "tok_123", receiptKey: KEY, ca: "-----BEGIN CERTIFICATE-----", name: "Locke" });
  // host + port, CA inline
  assert.equal(parseSafeConfig({ host: "192.168.1.14", port: 8091, token: "t", receiptKey: KEY, ca: CA }, undefined, allowed).url, "https://192.168.1.14:8091");
  // a user can't point the vault anywhere else
  assert.throws(() => parseSafeConfig({ url: "https://nevli:3001", token: "t", receipt_key: KEY }, CA, allowed), /doesn't allow/);
  assert.throws(() => parseSafeConfig({ url: "http://192.168.1.14:8091", token: "t", receipt_key: KEY }, CA, allowed), /https/);
  assert.throws(() => parseSafeConfig({ url: "https://192.168.1.14:8091" }, undefined, allowed), /the token, the receipt key, the CA certificate/);
  assert.throws(() => parseSafeConfig({ url: "https://192.168.1.14:8091", token: "t", receipt_key: "nothex" }, CA, allowed), /hexadecimal/);
  assert.throws(() => parseSafeConfig({ url: "https://192.168.1.14:8091", token: "t", receipt_key: KEY }, "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----", allowed), /valid PEM/);
  assert.throws(() => parseSafeConfig([], CA, allowed), /JSON object/);
  assert.throws(() => allowedOrigins("http://x"), /not https/);
  assert.deepEqual(allowedOrigins(""), []);
});

test("TLS: trusts the safe's own CA only; sends the token and checksum; reads JSON answers", async () => {
  let seen: Record<string, string | string[] | undefined> = {};
  let got = Buffer.alloc(0);
  const srv = createServer({ key: td("test-server.key"), cert: td("test-server.crt") }, (req, res) => {
    seen = { ...req.headers, url: req.url, method: req.method };
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      got = Buffer.concat(parts);
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ sha256: "abc", size: got.length }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const url = `https://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const cfg: SafeConfig = { url, token: "secret-token", receiptKey: KEY, ca: CA, connectedAt: "" };
  try {
    const r = await httpsTransport(cfg, "PUT", "/put?name=a.jpg&mtime=1", { authorization: "Bearer secret-token", "x-sha256": "abc" }, Buffer.from("hello"));
    assert.equal(r.status, 201);
    assert.deepEqual(r.body, { sha256: "abc", size: 5 });
    assert.equal(seen.authorization, "Bearer secret-token");
    assert.equal(seen["x-sha256"], "abc");
    assert.equal(seen.url, "/put?name=a.jpg&mtime=1");
    assert.equal(got.toString(), "hello");
    // Another CA (or the system's) isn't trusted.
    await assert.rejects(httpsTransport({ ...cfg, ca: td("other-ca.crt") }, "GET", "/receipts?after=0", {}), /certificate|self.signed|issuer/i);
  } finally {
    srv.close();
  }
});
