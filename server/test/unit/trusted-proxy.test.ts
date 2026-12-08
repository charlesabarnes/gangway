import { describe, expect, test } from "bun:test";
import { loadConfig } from "../../src/config.ts";
import { controlAllowRisk, controlGate } from "../../src/net/control-allow.ts";
import { clientIpResolver, parseTrustedProxies } from "../../src/net/trusted-proxy.ts";

const NPM = ["172.17.0.0/16"];

describe("clientIpResolver", () => {
  test("with no trusted proxies the socket peer is the visitor, whatever the header says", () => {
    const ip = clientIpResolver([]);
    expect(ip("203.0.113.9", "1.2.3.4")).toBe("203.0.113.9");
    expect(ip("172.17.0.2", "1.2.3.4")).toBe("172.17.0.2");
  });

  test("an IPv4 visitor on a dual-stack listener keeps its own IPv4 address", () => {
    expect(clientIpResolver([])("::ffff:203.0.113.9", null)).toBe("203.0.113.9");
    expect(clientIpResolver(NPM)("::ffff:203.0.113.9", "1.2.3.4")).toBe("203.0.113.9");
  });

  test("behind a trusted proxy the address the proxy saw is the visitor", () => {
    const ip = clientIpResolver(NPM);
    expect(ip("172.17.0.2", "198.51.100.7")).toBe("198.51.100.7");
    // A dual-stack listener reports the proxy as an IPv4-mapped IPv6 address.
    expect(ip("::ffff:172.17.0.2", "198.51.100.7")).toBe("198.51.100.7");
    expect(ip("172.17.0.2", "2001:db8::1")).toBe("2001:db8::1");
  });

  test("ignores the header from an untrusted peer", () => {
    expect(clientIpResolver(NPM)("203.0.113.9", "10.0.0.1")).toBe("203.0.113.9");
  });

  test("reads the header right to left and stops at the first untrusted hop", () => {
    const ip = clientIpResolver(NPM);
    expect(ip("172.17.0.2", "10.0.0.1, 198.51.100.7")).toBe("198.51.100.7");
    expect(
      clientIpResolver([...NPM, "192.0.2.0/24"])("172.17.0.2", "6.6.6.6, 198.51.100.7, 192.0.2.10"),
    ).toBe("198.51.100.7");
  });

  test("falls back to the peer when the header has nothing usable", () => {
    const ip = clientIpResolver(NPM);
    expect(ip("172.17.0.2", null)).toBe("172.17.0.2");
    expect(ip("172.17.0.2", "")).toBe("172.17.0.2");
    expect(ip("172.17.0.2", "172.17.0.3")).toBe("172.17.0.2"); // only trusted hops
    expect(ip("172.17.0.2", "198.51.100.7, <script>")).toBe("172.17.0.2"); // junk ends the walk
    expect(ip("", "198.51.100.7")).toBe("");
  });
});

describe("parseTrustedProxies / config", () => {
  test("accepts bare addresses and CIDRs in both families", () => {
    const l = parseTrustedProxies(["172.17.0.1", "10.0.0.0/8", "fd00::/8"]);
    expect([
      l.check("172.17.0.1"),
      l.check("172.17.0.2"),
      l.check("10.9.9.9"),
      l.check("fd12::1", "ipv6"),
    ]).toEqual([true, false, true, true]);
  });

  test.each(["npm", "172.17.0.0/33", "172.17.0.0/x", "fd00::/129", ""])(
    "refuses %p rather than trusting nobody",
    (bad) => {
      expect(() => parseTrustedProxies([bad])).toThrow("trusted proxy");
    },
  );

  test("GANGWAY_TRUSTED_PROXIES is a comma-separated list; unset is empty", () => {
    expect(loadConfig({}, {}).trustedProxies).toEqual([]);
    expect(
      loadConfig({ GANGWAY_TRUSTED_PROXIES: "172.17.0.0/16, 127.0.0.1" }, {}).trustedProxies,
    ).toEqual(["172.17.0.0/16", "127.0.0.1"]);
    expect(loadConfig({}, { trustedProxies: ["10.0.0.0/8"] }).trustedProxies).toEqual([
      "10.0.0.0/8",
    ]);
  });
});

describe("GANGWAY_CONTROL_ALLOW", () => {
  test("is a comma-separated list like the trusted proxies; unset lets everyone in", () => {
    expect(loadConfig({}, {}).controlAllow).toEqual([]);
    expect(controlGate([])).toBeNull();
    expect(
      loadConfig({ GANGWAY_CONTROL_ALLOW: "192.168.0.0/16, 100.64.0.0/10" }, {}).controlAllow,
    ).toEqual(["192.168.0.0/16", "100.64.0.0/10"]);
    expect(() => controlGate(["lan"])).toThrow("control allow entry");
  });

  test("says when the proxy in front would let everyone through anyway", () => {
    expect(controlAllowRisk([], [])).toBeNull();
    expect(controlAllowRisk(["192.168.0.0/16"], [])).toContain("GANGWAY_TRUSTED_PROXIES is empty");
    expect(controlAllowRisk(["172.16.0.0/12"], ["172.17.0.0/16"])).toContain(
      "includes the trusted proxy 172.17.0.0/16",
    );
    expect(controlAllowRisk(["192.168.0.0/16"], ["172.17.0.0/16"])).toBeNull();
  });
});
