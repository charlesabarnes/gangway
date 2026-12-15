import { z } from "zod";
import { publicOriginFor, type PublicOrigin } from "@gangway/shared/url";
import { buildLabels, LABEL, labelsFromRoute, type LabelContext } from "../docker/labels.ts";
import { unprocessable } from "../errors.ts";
import { parseBytes } from "../util/bytes.ts";
import { parseDuration } from "../util/duration.ts";
import { obj, type Json } from "../util/json.ts";
import { literal } from "./compose-generate.ts";
import { arr, policyViolations } from "./compose-policy.ts";
import { sizeViolations } from "./compose-size.ts";
import type { PlannedRoute } from "./planned-route.ts";

const portNumber = z.number().int().min(1).max(65535);

const ServiceExtensionSchema = z.strictObject({
  expose: z.boolean().optional(),
  subdomain: z.string().min(1).max(40).optional(),
  primary: z.boolean().optional(),
  port: portNumber.optional(),
  health: z
    .string()
    .regex(/^\/[\x21-\x7e]*$/, "a path starting with /")
    .max(200)
    .optional(),
});
export type ServiceExtension = z.infer<typeof ServiceExtensionSchema>;

const StackExtensionSchema = z.strictObject({
  ttl: z
    .string()
    .refine((s) => parseDuration(s) !== null, "expected a duration like 12h or 7d")
    .optional(),
  seed: z
    .union([
      z.string().min(1),
      z.strictObject({ service: z.string().min(1), command: z.string().min(1) }),
    ])
    .optional(),
  visibility: z.enum(["public", "unlisted", "private"]).optional(),
  idle: z
    .string()
    .refine(
      (s) => s === "never" || parseDuration(s) !== null,
      "expected a duration like 30m, or never",
    )
    .optional(),
  release: z.string().min(1).max(8192).optional(),
});
export type StackExtension = z.infer<typeof StackExtensionSchema>;

export type ServiceModel = {
  name: string;
  image: string | null;
  hasBuild: boolean;
  publishedTargets: number[];
  exposed: number[];
  x: ServiceExtension;
};

export type ComposeModel = {
  services: ServiceModel[];
  networks: string[];
  volumes: string[];
  x: StackExtension;
  violations: string[];
};

function parseExtension<T>(schema: z.ZodType<T>, raw: unknown, where: string): T {
  const r = schema.safeParse(raw ?? {});
  if (r.success) {
    return r.data;
  }
  const i = r.error.issues[0];
  const path = i?.path.length ? `.${i.path.join(".")}` : "";
  throw unprocessable(`${where}: x-gangway${path}: ${i?.message ?? "invalid"}`);
}

export function parseComposeModel(
  project: string,
  resolved: unknown,
  sourceDirs: readonly string[] = [],
  limits: PreviewLimits = NO_LIMITS,
): ComposeModel {
  const doc = obj(resolved);
  const rawServices = obj(doc["services"]);
  if (Object.keys(rawServices).length === 0) {
    throw unprocessable("the compose file defines no services");
  }

  const services = Object.entries(rawServices).map(([name, raw]): ServiceModel => {
    const s = obj(raw);
    return {
      name,
      image: typeof s["image"] === "string" ? s["image"] : null,
      hasBuild: s["build"] !== undefined && s["build"] !== null,
      publishedTargets: arr(s["ports"])
        .map(obj)
        .filter((p) => (p["protocol"] ?? "tcp") === "tcp" && typeof p["target"] === "number")
        .map((p) => p["target"] as number),
      exposed: arr(s["expose"])
        .map((e) => Number(String(e).split("/")[0]))
        .filter((n) => Number.isInteger(n) && n > 0),
      x: parseExtension(ServiceExtensionSchema, s["x-gangway"], `service "${name}"`),
    };
  });

  return {
    services,
    networks: Object.keys(obj(doc["networks"])),
    volumes: Object.keys(obj(doc["volumes"])),
    x: parseExtension(StackExtensionSchema, doc["x-gangway"], "stack"),
    violations: [
      ...policyViolations(project, doc, sourceDirs),
      ...sizeViolations(doc, limits.containers),
    ],
  };
}

export type StackInput = {
  resolved: unknown;
  planProject: string;
  model: ComposeModel;
  routes: PlannedRoute[];
  createdAt: Date;
  ctx: LabelContext;
  publishBind: string;
  origin: PublicOrigin;
  extraEnv?: Record<string, string>;
  sharedNetwork?: string | null;
  limits?: PreviewLimits | undefined;
  hostCpus?: number | null | undefined;
  runtime?: string | null | undefined;
};

/** The operator's ceiling for every preview container, and how many of them; 0 leaves a limit off. */
export type PreviewLimits = { memoryBytes: number; cpus: number; pids: number; containers: number };

export const NO_LIMITS: PreviewLimits = { memoryBytes: 0, cpus: 0, pids: 0, containers: 0 };

/** What placement holds for a preview: each container may use up to the memory limit. */
export const reservedBytes = (limits: PreviewLimits | undefined, model: ComposeModel) =>
  (limits?.memoryBytes ?? 0) * model.services.length;

const positive = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
};

// The smallest of the operator's cap and whatever the file asked for, in either spelling; 0 is none.
const tightest = (...values: (number | null)[]) => {
  const set = values.filter((n): n is number => n !== null && n > 0);
  return set.length > 0 ? Math.min(...set) : 0;
};

const setOrDrop = (target: Json, key: string, value: unknown) => {
  if (value === 0 || value === null || value === undefined) {
    delete target[key];
  } else {
    target[key] = value;
  }
};

/**
 * One preview must not be able to take the host down with it (memory, a fork bomb), and gains
 * no privilege after it starts. Compose refuses two different values for one limit, so each
 * limit ends up in its top-level key alone.
 */
function confine(svc: Json, cap: PreviewLimits, hostCpus: number | null): void {
  const deploy = obj(svc["deploy"]);
  const resources = obj(deploy["resources"]);
  const limits = obj(resources["limits"]);
  const reservations = obj(resources["reservations"]);

  const memory = tightest(
    cap.memoryBytes || null,
    parseBytes(svc["mem_limit"]),
    parseBytes(limits["memory"]),
  );
  const wanted = tightest(cap.cpus || null, positive(svc["cpus"]), positive(limits["cpus"]));
  const cpus = Math.min(wanted, positive(hostCpus) ?? wanted);
  const pids = tightest(cap.pids || null, positive(svc["pids_limit"]), positive(limits["pids"]));
  for (const key of ["memory", "cpus", "pids"]) {
    delete limits[key];
  }

  setOrDrop(svc, "mem_limit", memory && String(memory));
  // Without this the container may swap as much again as its limit.
  setOrDrop(svc, "memswap_limit", memory && String(memory));
  if (memory > 0) {
    // Docker refuses a reservation above the limit.
    for (const [target, key] of [
      [svc, "mem_reservation"],
      [reservations, "memory"],
    ] as const) {
      const asked = parseBytes(target[key]);
      if (asked !== null && asked > memory) {
        target[key] = String(memory);
      }
    }
  }
  setOrDrop(svc, "cpus", cpus);
  setOrDrop(svc, "pids_limit", pids);

  setIfAny(resources, "limits", limits);
  setIfAny(deploy, "resources", resources);
  setIfAny(svc, "deploy", deploy);

  svc["security_opt"] = ["no-new-privileges:true"];
  const dropped = new Set(arr(svc["cap_drop"]).map((c) => String(c).toUpperCase()));
  svc["cap_drop"] = ["ALL"];
  const kept = dropped.has("ALL") ? [] : KEPT_CAPABILITIES.filter((c) => !dropped.has(c));
  setIfAny(svc, "cap_add", kept);
}

// An empty object or list is dropped rather than written.
const setIfAny = (target: Json, key: string, value: object) => {
  if (Object.keys(value).length > 0) {
    target[key] = value;
  } else {
    delete target[key];
  }
};

/** What an image needs to start as root, fix its files' owners and step down to its own user. */
export const KEPT_CAPABILITIES = [
  "CHOWN",
  "DAC_OVERRIDE",
  "FOWNER",
  "FSETID",
  "KILL",
  "SETGID",
  "SETUID",
  "NET_BIND_SERVICE",
  "SYS_CHROOT",
] as const;

const envKey = (service: string) =>
  `GANGWAY_URL_${service.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;

function asMap(v: unknown): Record<string, unknown> {
  if (!Array.isArray(v)) {
    return { ...obj(v) };
  }
  return Object.fromEntries(
    v.map((e) => {
      const text = String(e);
      const i = text.indexOf("=");
      return i === -1 ? [text, null] : [text.slice(0, i), text.slice(i + 1)];
    }),
  );
}

// destroy and the data browser find containers, volumes and images by these labels.
const theirLabels = (labels: unknown) =>
  Object.fromEntries(
    Object.entries(asMap(labels)).filter(
      ([k]) => !k.startsWith("gangway.") && !k.startsWith("com.docker.compose."),
    ),
  );

// Pinned when it has a digest, or a tag: a colon after the last slash.
const pinned = (image: string) =>
  image.includes("@") || image.includes(":", image.lastIndexOf("/") + 1);

const withTag = (image: string) => (pinned(image) ? image : `${image}:latest`);

/** A built image keeps compose's `<project>-<service>` name: `image: app` is every preview's `app`. */
function namespaceBuiltImages(services: Json, project: string): void {
  const renamed = new Map<string, string>();
  for (const [name, raw] of Object.entries(services)) {
    const svc = obj(raw);
    if (svc["build"] === undefined || svc["build"] === null) {
      continue;
    }
    if (typeof svc["image"] === "string") {
      renamed.set(withTag(svc["image"]), `${project}-${name}`);
    }
    delete svc["image"];
  }
  for (const raw of Object.values(services)) {
    const svc = obj(raw);
    const to = typeof svc["image"] === "string" ? renamed.get(withTag(svc["image"])) : undefined;
    if (to && (svc["build"] === undefined || svc["build"] === null)) {
      svc["image"] = to;
    }
  }
}

function stripBuildLabels(svc: Json): void {
  if (svc["build"] && typeof svc["build"] === "object") {
    const build = obj(svc["build"]);
    if (build["labels"] !== undefined) {
      build["labels"] = theirLabels(build["labels"]);
    }
    svc["build"] = build;
  }
}

/** Networks or volumes, each labelled as ours and without compose's default `<project>_<key>` name. */
function ownSection(section: Json, planProject: string, ownership: Record<string, string>): Json {
  for (const [key, raw] of Object.entries(section)) {
    const r = obj(raw);
    if (r["name"] === `${planProject}_${key}`) {
      delete r["name"];
    }
    r["labels"] = { ...theirLabels(r["labels"]), ...ownership };
    section[key] = r;
  }
  return section;
}

export function buildStack(i: StackInput): string {
  const doc = structuredClone(obj(i.resolved));
  const previewId = i.routes[0]?.previewId ?? "";
  const ownership = {
    [LABEL.instance]: i.ctx.instance,
    [LABEL.env]: i.ctx.env,
    [LABEL.project]: i.ctx.project,
    [LABEL.previewId]: previewId,
    ...(i.ctx.orgId ? { [LABEL.org]: i.ctx.orgId } : {}),
  };
  const urls = Object.fromEntries(
    i.routes.map((r) => [envKey(r.service), publicOriginFor(r.hostname, i.origin)]),
  );
  const primary = i.routes.find((r) => r.primary) ?? i.routes[0];

  doc["name"] = i.ctx.project;

  const services = obj(doc["services"]);
  for (const [name, raw] of Object.entries(services)) {
    const svc = obj(raw);
    const route = i.routes.find((r) => r.service === name);
    const mine = route
      ? buildLabels(labelsFromRoute({ ...route, createdAt: i.createdAt }, i.ctx))
      : ownership;
    svc["labels"] = { ...theirLabels(svc["labels"]), ...mine };
    stripBuildLabels(svc);

    if (route) {
      svc["ports"] = [
        {
          mode: "ingress",
          host_ip: i.publishBind,
          target: route.containerPort,
          published: String(route.upstream.port),
          protocol: "tcp",
        },
      ];
    } else {
      delete svc["ports"];
    }

    const self = route ?? primary;
    svc["environment"] = {
      ...asMap(svc["environment"]),
      ...literal(i.extraEnv),
      GANGWAY_PREVIEW_ID: previewId,
      ...urls,
      ...(self ? { PUBLIC_URL: publicOriginFor(self.hostname, i.origin) } : {}),
    };
    confine(svc, i.limits ?? NO_LIMITS, i.hostCpus ?? null);
    if (i.runtime) {
      svc["runtime"] = i.runtime;
    }
    services[name] = svc;
  }
  namespaceBuiltImages(services, i.ctx.project);

  for (const kind of ["networks", "volumes"] as const) {
    const section = ownSection(obj(doc[kind]), i.planProject, ownership);
    if (Object.keys(section).length > 0) {
      doc[kind] = section;
    }
  }

  if (i.sharedNetwork) {
    doc["networks"] = {
      ...obj(doc["networks"]),
      default: { name: i.sharedNetwork, external: true },
    };
  }

  return `${JSON.stringify(doc, null, 2)}\n`;
}
