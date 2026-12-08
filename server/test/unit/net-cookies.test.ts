import { describe, expect, test } from "bun:test";
import { buildResponseHeaders, hostOnlyCookie } from "../../src/net/headers.ts";

const SHARED = ["gway.example", "previews.client.example"];

describe("cookies a preview sets on a domain it shares", () => {
  test.each([
    ["sid=1; Domain=gway.example; Path=/", "sid=1; Path=/"],
    ["sid=1; domain=.GWAY.example; Secure", "sid=1; Secure"],
    ["sid=1; Domain=example", "sid=1"],
    ["sid=1; Domain=client.example", "sid=1"],
    ["sid=1; Domain=app.gway.example; Path=/", "sid=1; Domain=app.gway.example; Path=/"],
    ["sid=1; Domain=other.example", "sid=1; Domain=other.example"],
    ["domain=gway.example; Path=/", "domain=gway.example; Path=/"],
  ])("%s becomes %s", (cookie, want) => {
    expect(hostOnlyCookie(cookie, SHARED)).toBe(want);
  });

  test("only a server that orgs share rewrites, and other cookies pass untouched", () => {
    const src = new Headers();
    src.append("set-cookie", "a=1; Domain=gway.example");
    src.append("set-cookie", "b=2; Path=/");
    const shared = buildResponseHeaders(src, { unlisted: false, sharedDomains: () => SHARED });
    expect(shared.getSetCookie()).toEqual(["a=1", "b=2; Path=/"]);
    const alone = buildResponseHeaders(src, { unlisted: false, sharedDomains: () => [] });
    expect(alone.getSetCookie()).toEqual(["a=1; Domain=gway.example", "b=2; Path=/"]);
  });
});
