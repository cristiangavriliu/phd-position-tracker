import assert from "node:assert/strict";
import { once } from "node:events";
import { type AddressInfo, createServer } from "node:net";
import { test } from "node:test";
import { checkedAddresses, downloadLogo, imageType, isPublicAddress, redirectTarget, refreshLogos } from "../src/logos.ts";
import { testApp } from "./helper.ts";

test("only public addresses", () => {
  for (const address of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
    "192.0.2.1", "198.18.0.1", "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fc00::1", "fd12::1", "ff02::1", "::ffff:127.0.0.1",
    "::ffff:7f00:1", "::ffff:10.0.0.1", "::127.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::", "2001::1", "2001:db8::1", "localhost", ""]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ["9.9.9.9", "172.15.0.1", "172.32.0.1", "100.128.0.1", "2620:fe::fe"]) assert.equal(isPublicAddress(address), true, address);
});

test("a host is refused if one of its addresses is not public", async () => {
  const resolve = (...addresses: string[]) => async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  assert.deepEqual(await checkedAddresses("logo.example", resolve("9.9.9.9")), [{ address: "9.9.9.9", family: 4 }]);
  await assert.rejects(checkedAddresses("logo.example", resolve("9.9.9.9", "10.0.0.1")), /not a public address/);
  await assert.rejects(checkedAddresses("logo.example", resolve()), /not a public address/);
});

test("nothing ever connects to the local machine", async () => {
  let connections = 0;
  const server = createServer((socket) => { connections++; socket.destroy(); }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const local = async () => [{ address: "127.0.0.1", family: 4 }];
  for (const url of [`https://127.0.0.1:${port}/`, `https://2130706433:${port}/`, `https://0x7f.1:${port}/`, `https://[::1]:${port}/`,
    `https://[::ffff:127.0.0.1]:${port}/`, `https://localhost:${port}/`, `https://logo.example:${port}/`]) {
    await assert.rejects(downloadLogo(url, url.includes("logo.example") ? local : undefined), /not a public address/, url);
  }
  await assert.rejects(downloadLogo(`http://127.0.0.1:${port}/`), /not https/);
  server.close();
  assert.equal(connections, 0);
});

test("redirects stay on the host or its subdomains", () => {
  const url = new URL("https://example.org/logo");
  assert.equal(redirectTarget(url, url, "/new.png").href, "https://example.org/new.png");
  assert.equal(redirectTarget(url, url, "https://www.example.org/x").href, "https://www.example.org/x");
  for (const target of ["https://example.com/", "https://badexample.org/", "https://example.org.evil.example/", "//127.0.0.1/", "https://org/"]) {
    assert.throws(() => redirectTarget(url, url, target), /another host/, target);
  }
});

test("the type comes from the content", () => {
  const types: [string | Buffer, string | null][] = [
    [Buffer.from("89504e470d0a1a0a00", "hex"), "image/png"], [Buffer.from("ffd8ffe0", "hex"), "image/jpeg"],
    [Buffer.from("RIFF\x10\0\0\0WEBPVP8 ", "latin1"), "image/webp"], [Buffer.from("RIFF\x10\0\0\0WAVEfmt ", "latin1"), null],
    [Buffer.from("0000010001", "hex"), "image/x-icon"], ["<svg xmlns='x'/>", "image/svg+xml"],
    ['\uFEFF<?xml version="1.0"?>\n<!-- a --><!DOCTYPE svg PUBLIC "x" "y">\n<svg>', "image/svg+xml"],
    ["<html><svg></svg></html>", null], ["<!DOCTYPE html><html>", null], ["<svgx>", null], ["", null],
  ];
  for (const [content, type] of types) assert.equal(imageType(Buffer.from(content as Buffer)), type, String(content));
});

test("a logo is kept if a refresh fails, and served so that a script in it cannot run", async (t) => {
  const { call, sql } = await testApp();
  const errors = t.mock.method(console, "error", () => {});
  await sql`update institutions set logo_url = 'https://logo.example/a'`;
  const svg = "<svg><script>alert(1)</script></svg>";
  let downloads = 0;
  const good = async () => { downloads++; return { bytes: Buffer.from(svg), type: "image/svg+xml" }; };
  const bad = async () => { downloads++; throw new Error("status 500"); };

  assert.equal((await call("GET", "/api/institutions/1/logo")).status, 404);
  await refreshLogos(sql, bad);
  await refreshLogos(sql, good); // too early for another try
  assert.equal(downloads, 1);
  await sql`update institutions set logo_tried_at = now() - interval '25 hours'`;
  await refreshLogos(sql, good);
  await sql`update institutions set logo_tried_at = now() - interval '31 days', logo_fetched_at = now() - interval '31 days'`;
  await refreshLogos(sql, bad);
  assert.deepEqual([downloads, errors.mock.callCount()], [3, 2]);

  const logo = await call("GET", "/api/institutions/1/logo");
  assert.deepEqual([logo.status, logo.body, logo.headers.get("Content-Type"), logo.headers.get("Cache-Control"), logo.headers.get("X-Content-Type-Options"), logo.headers.get("Content-Security-Policy")],
    [200, svg, "image/svg+xml", "private, max-age=86400", "nosniff", "default-src 'none'; style-src 'unsafe-inline'; sandbox"]);
});

test("a strange file never keeps the server busy", () => {
  const start = performance.now();
  for (const text of ["<!---->".repeat(40), "<!---->".repeat(70_000), "<!DOCTYPE " + "a".repeat(500_000), "<!DOCTYPE a[" + "]".repeat(500_000),
    "<!--" + "-".repeat(500_000), "<?xml ".repeat(80_000), " ".repeat(500_000), "<!DOCTYPE a [ ] >".repeat(30_000)]) {
    assert.equal(imageType(Buffer.from(text)), null);
  }
  assert.ok(performance.now() - start < 1000);
  assert.equal(imageType(Buffer.from(`${"<!-- a -->\n".repeat(40)}<svg>`)), "image/svg+xml");
});
