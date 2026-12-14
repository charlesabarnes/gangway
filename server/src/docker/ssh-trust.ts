import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const knownHostsFile = () => join(homedir(), ".ssh", "known_hosts");

export function knownKeys(host: string, port: number, file = knownHostsFile()): Set<string> {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return new Set();
  }
  const name = port === 22 ? host : `[${host}]:${port}`;
  const keys = new Set<string>();
  for (const line of text.split("\n")) {
    const [names, , key] = line.trim().split(/\s+/);
    if (names && key && !/^[#@|]/.test(names) && names.split(",").includes(name)) {
      keys.add(key);
    }
  }
  return keys;
}

export function sshTrust(host: string, port: number, file?: string) {
  const agent = process.env["SSH_AUTH_SOCK"];
  return {
    ...(agent === undefined || agent === "" ? {} : { agent }),
    hostVerifier: (key: Buffer) => knownKeys(host, port, file).has(key.toString("base64")),
  };
}
