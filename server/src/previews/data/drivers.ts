import { must } from "@gangway/shared/must";
import type { AddonId } from "@gangway/shared/addons";
import { ADDON_USER } from "../addons.ts";

export type Cell = string | null;
export type QueryResult = {
  columns: string[];
  rows: Cell[][];
  truncated: boolean;
  message: string | null;
};
export type Table = { schema: string; name: string };

export const MAX_ROWS = 1000;
const STATEMENT_TIMEOUT_S = 15;

const sh = (script: string, ...args: string[]) => ["sh", "-c", script, "sh", ...args];

export function queryArgv(addon: AddonId, text: string, write: boolean): string[] {
  switch (addon) {
    case "postgres":
      return [
        "psql",
        "-X",
        "-q",
        "-U",
        ADDON_USER,
        "-d",
        ADDON_USER,
        "--csv",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        `SET statement_timeout = '${STATEMENT_TIMEOUT_S}s'`,
        ...(write ? [] : ["-c", "SET default_transaction_read_only = on"]),
        "-c",
        text,
      ];
    case "mysql":
      return sh(
        `MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot --database=${ADDON_USER} --batch --init-command="SET SESSION max_execution_time=${STATEMENT_TIMEOUT_S * 1000};${write ? "" : " SET SESSION TRANSACTION READ ONLY;"}" -e "$1"`,
        text,
      );
    case "redis": {
      const argv = redisArgv(text);
      return sh(`REDISCLI_AUTH="$REDIS_PASSWORD" exec redis-cli --no-auth-warning "$@"`, ...argv);
    }
  }
}

export function tablesQuery(addon: Exclude<AddonId, "redis">): string {
  return addon === "postgres"
    ? "select table_schema as schema, table_name as name from information_schema.tables where table_schema not in ('pg_catalog', 'information_schema') order by 1, 2"
    : `select table_schema as \`schema\`, table_name as name from information_schema.tables where table_schema = '${ADDON_USER}' order by 2`;
}

export function rowsQuery(
  addon: Exclude<AddonId, "redis">,
  t: Table,
  limit: number,
  offset: number,
): string {
  const q =
    addon === "postgres"
      ? (s: string) => `"${s.replaceAll('"', '""')}"`
      : (s: string) => `\`${s.replaceAll("`", "``")}\``;
  return `select * from ${q(t.schema)}.${q(t.name)} limit ${Math.trunc(limit)} offset ${Math.trunc(offset)}`;
}

export function tokenize(text: string): string[] {
  const out: string[] = [];
  let cur = "",
    inWord = false,
    quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text.charAt(i);
    if (quote) {
      if (c === quote) {
        quote = null;
        continue;
      }
      if (c === "\\" && quote === '"' && i + 1 < text.length) {
        cur += text.charAt(++i);
        continue;
      }
      cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      inWord = true;
    } else if (/\s/.test(c)) {
      if (inWord) {
        out.push(cur);
        cur = "";
        inWord = false;
      }
    } else {
      cur += c;
      inWord = true;
    }
  }
  if (quote) {
    throw new Error("an unclosed quote");
  }
  if (inWord) {
    out.push(cur);
  }
  return out;
}

const REDIS_READ = new Set([
  "GET",
  "MGET",
  "STRLEN",
  "GETRANGE",
  "EXISTS",
  "TYPE",
  "TTL",
  "PTTL",
  "KEYS",
  "SCAN",
  "DBSIZE",
  "INFO",
  "PING",
  "RANDOMKEY",
  "HGET",
  "HMGET",
  "HGETALL",
  "HKEYS",
  "HVALS",
  "HLEN",
  "HEXISTS",
  "HSCAN",
  "LRANGE",
  "LLEN",
  "LINDEX",
  "SMEMBERS",
  "SCARD",
  "SISMEMBER",
  "SSCAN",
  "SRANDMEMBER",
  "ZRANGE",
  "ZRANGEBYSCORE",
  "ZREVRANGE",
  "ZCARD",
  "ZSCORE",
  "ZRANK",
  "ZSCAN",
  "ZCOUNT",
  "XRANGE",
  "XREVRANGE",
  "XLEN",
  "XINFO",
  "OBJECT",
  "MEMORY",
  "TIME",
  "DUMP",
]);
const REDIS_NEVER = new Set([
  "MONITOR",
  "SUBSCRIBE",
  "PSUBSCRIBE",
  "SSUBSCRIBE",
  "SYNC",
  "PSYNC",
  "SHUTDOWN",
  "CONFIG",
  "DEBUG",
  "MODULE",
  "ACL",
  "REPLICAOF",
  "SLAVEOF",
  "CLIENT",
  "FAILOVER",
  "CLUSTER",
  "SAVE",
  "BGSAVE",
  "BGREWRITEAOF",
  "MIGRATE",
  "BLPOP",
  "BRPOP",
  "BLMOVE",
  "BZPOPMIN",
  "BZPOPMAX",
  "XREAD",
  "XREADGROUP",
  "WAIT",
  "SCRIPT",
  "FUNCTION",
]);

function redisArgv(text: string): string[] {
  const argv = tokenize(text);
  if (argv.length === 0) {
    throw new Error("no command");
  }
  if (argv.length > 256) {
    throw new Error("too many arguments");
  }
  return argv;
}

export function redisRefusal(text: string, write: boolean): string | null {
  let argv: string[];
  try {
    argv = redisArgv(text);
  } catch (e) {
    return e instanceof Error ? e.message : "cannot parse the command";
  }
  const cmd = must(argv[0], "a redis command").toUpperCase();
  if (cmd.startsWith("-")) {
    return "a command starts with its name, not an option";
  }
  if (REDIS_NEVER.has(cmd)) {
    return `${cmd} is not available here`;
  }
  if (!write && !REDIS_READ.has(cmd)) {
    return `${cmd} can change data: turn on writes to run it`;
  }
  return null;
}

export function parseCsv(text: string): { columns: string[]; rows: Cell[][] } {
  const records: Cell[][] = [];
  let rec: Cell[] = [],
    field = "",
    quoted = false,
    inQuotes = false,
    any = false;
  const endField = () => {
    rec.push(!quoted && field === "" ? null : field);
    field = "";
    quoted = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text.charAt(i);
    any = true;
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
      quoted = true;
    } else if (c === ",") {
      endField();
    } else if (c === "\n") {
      endField();
      records.push(rec);
      rec = [];
      any = false;
    } else if (c !== "\r") {
      field += c;
    }
  }
  if (any || field !== "" || rec.length > 0) {
    endField();
    records.push(rec);
  }
  const [header, ...rows] = records;
  return { columns: (header ?? []).map((h) => h ?? ""), rows };
}

const BATCH_ESCAPES = new Map([
  ["t", "\t"],
  ["n", "\n"],
  ["0", "\0"],
]);

export function parseBatch(text: string): { columns: string[]; rows: Cell[][] } {
  const unescape = (s: string): Cell =>
    s === "NULL" ? null : s.replace(/\\(.)/g, (_, c: string) => BATCH_ESCAPES.get(c) ?? c);
  const lines = text.split("\n").filter((l, i, a) => !(l === "" && i === a.length - 1));
  const [header, ...rest] = lines;
  if (header === undefined) {
    return { columns: [], rows: [] };
  }
  return { columns: header.split("\t"), rows: rest.map((l) => l.split("\t").map(unescape)) };
}

function parseRedis(text: string): { columns: string[]; rows: Cell[][] } {
  const lines = text.split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  return { columns: ["value"], rows: lines.map((l) => [l]) };
}

export function parse(addon: AddonId, text: string): { columns: string[]; rows: Cell[][] } {
  switch (addon) {
    case "postgres":
      return parseCsv(text);
    case "mysql":
      return parseBatch(text);
    case "redis":
    default:
      return parseRedis(text);
  }
}
