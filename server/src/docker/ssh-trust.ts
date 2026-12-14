import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type Dockerode from "dockerode";

type Algorithms = NonNullable<NonNullable<Dockerode.DockerOptions["sshOptions"]>["algorithms"]>;
type ServerHostKeyAlgorithm = Extract<Algorithms["serverHostKey"], readonly unknown[]>[number];

const knownHostsFile = () => join(homedir(), ".ssh", "known_hosts");

const OFFERED: Record<string, readonly ServerHostKeyAlgorithm[]> = {
  "ssh-ed25519": ["ssh-ed25519"],
  "ecdsa-sha2-nistp256": ["ecdsa-sha2-nistp256"],
  "ecdsa-sha2-nistp384": ["ecdsa-sha2-nistp384"],
  "ecdsa-sha2-nistp521": ["ecdsa-sha2-nistp521"],
  "ssh-rsa": ["rsa-sha2-512", "rsa-sha2-256"],
};

function linesOf(file: string): string[][] {
  try {
    return readFileSync(file, "utf8")
      .split("\n")
      .map((line) => line.trim().split(/\s+/));
  } catch {
    return [];
  }
}

export function knownKeys(
  host: string,
  port: number,
  file = knownHostsFile(),
): Map<string, string> {
  const name = port === 22 ? host : `[${host}]:${port}`;
  const lines = linesOf(file);
  const revoked = new Set(lines.filter((l) => l[0] === "@revoked").map((l) => l[3] ?? ""));
  const keys = new Map<string, string>();
  for (const [names, type, key] of lines) {
    const listed = names && !/^[#@|]/.test(names) && names.split(",").includes(name);
    if (listed && type && key && !revoked.has(key)) {
      keys.set(key, type);
    }
  }
  return keys;
}

export function sshTrust(host: string, port: number, file?: string) {
  const agent = process.env["SSH_AUTH_SOCK"];
  const types = new Set(knownKeys(host, port, file).values());
  const serverHostKey = [...types].flatMap((t) => OFFERED[t] ?? []);
  return {
    ...(agent === undefined || agent === "" ? {} : { agent }),
    ...(serverHostKey.length === 0 ? {} : { algorithms: { serverHostKey } }),
    hostVerifier: (key: Buffer) => knownKeys(host, port, file).has(key.toString("base64")),
  };
}
