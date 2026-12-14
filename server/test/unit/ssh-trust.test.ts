import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDockerHost } from "../../src/docker/parse.ts";
import { knownKeys, sshTrust } from "../../src/docker/ssh-trust.ts";

const KEY = Buffer.from("the host key").toString("base64");
const OTHER = Buffer.from("another key").toString("base64");

function hostsFile(text: string): string {
  const file = join(mkdtempSync(join(tmpdir(), "gw-known-")), "known_hosts");
  writeFileSync(file, text);
  return file;
}

describe("ssh host trust", () => {
  test("only a key listed for the host and port in known_hosts is accepted", () => {
    const file = hostsFile(
      [
        "# a comment",
        `10.0.0.5 ssh-ed25519 ${KEY}`,
        `[10.0.0.6]:2222,pool.example ssh-ed25519 ${OTHER} note`,
        `|1|hashed|entry ssh-ed25519 ${KEY}`,
        `@revoked 10.0.0.7 ssh-ed25519 ${Buffer.from("an old key").toString("base64")}`,
      ].join("\n"),
    );
    expect([...knownKeys("10.0.0.5", 22, file).keys()]).toEqual([KEY]);
    expect([...knownKeys("10.0.0.6", 2222, file).keys()]).toEqual([OTHER]);
    expect(knownKeys("10.0.0.6", 22, file).size).toBe(0);
    expect(knownKeys("10.0.0.7", 22, file).size).toBe(0);
    const trust = sshTrust("10.0.0.5", 22, file);
    expect(trust.hostVerifier(Buffer.from("the host key"))).toBe(true);
    expect(trust.hostVerifier(Buffer.from("another key"))).toBe(false);
  });

  test("a revoked key is refused even where a plain line still lists it", () => {
    const file = hostsFile(
      [
        `10.0.0.5 ssh-ed25519 ${KEY}`,
        `@revoked * ssh-ed25519 ${KEY}`,
        `10.0.0.5 ssh-rsa ${OTHER}`,
      ].join("\n"),
    );
    const trust = sshTrust("10.0.0.5", 22, file);
    expect(trust.hostVerifier(Buffer.from("the host key"))).toBe(false);
    expect(trust.hostVerifier(Buffer.from("another key"))).toBe(true);
  });

  test("the host is asked only for the kinds of key that are trusted for it", () => {
    const rsa = sshTrust("10.0.0.5", 22, hostsFile(`10.0.0.5 ssh-rsa ${KEY}`));
    expect(rsa.algorithms).toEqual({ serverHostKey: ["rsa-sha2-512", "rsa-sha2-256"] });
    const both = hostsFile(`10.0.0.5 ssh-ed25519 ${KEY}\n10.0.0.5 ecdsa-sha2-nistp256 ${OTHER}`);
    expect(sshTrust("10.0.0.5", 22, both).algorithms).toEqual({
      serverHostKey: ["ssh-ed25519", "ecdsa-sha2-nistp256"],
    });
    expect(sshTrust("10.0.0.9", 22, both).algorithms).toBeUndefined();
  });

  test("with no known_hosts file every host key is refused", () => {
    const trust = sshTrust("10.0.0.5", 22, join(tmpdir(), "gw-no-such-known-hosts"));
    expect(trust.hostVerifier(Buffer.from("the host key"))).toBe(false);
  });

  test("an ssh docker host signs in through the agent and checks the host key", () => {
    const before = process.env["SSH_AUTH_SOCK"];
    process.env["SSH_AUTH_SOCK"] = "/tmp/agent.sock";
    try {
      const o = parseDockerHost("ssh://gangway@10.0.0.5:2222");
      expect(o).toMatchObject({ protocol: "ssh", host: "10.0.0.5", port: 2222 });
      expect(o.sshOptions).toMatchObject({ agent: "/tmp/agent.sock", port: 2222 });
      expect(typeof (o.sshOptions as { hostVerifier?: unknown }).hostVerifier).toBe("function");
    } finally {
      if (before === undefined) {
        delete process.env["SSH_AUTH_SOCK"];
      } else {
        process.env["SSH_AUTH_SOCK"] = before;
      }
    }
  });
});
