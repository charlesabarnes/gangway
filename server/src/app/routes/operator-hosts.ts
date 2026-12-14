import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import type { Hono } from "hono";
import { HostRegisterSchema } from "@gangway/shared/hosts-api";
import { HOME_ORG_ID } from "../../db/repos/orgs.ts";
import { conflict, notFound, unprocessable } from "../../errors.ts";
import type { AppEnv } from "../env.ts";
import { readJson } from "../problem.ts";
import { requirePermission } from "../middleware/auth.ts";
import {
  drainHost,
  hostIdOf,
  registerHost,
  removeHost,
  toWire,
  type HostRouteDeps,
} from "./hosts.ts";

const PATH = "/operator/orgs/:id/hosts/:hostId";

function orgOf(d: HostRouteDeps, id: string) {
  const org = d.orgs.get(id);
  if (!org) {
    throw notFound(`no such org: ${id}`);
  }
  if (org.id === HOME_ORG_ID) {
    throw conflict("the home org's hosts are managed under /v1/hosts", { orgId: org.id });
  }
  return org;
}

function ownedBy(d: HostRouteDeps, orgId: string, rawHostId: string) {
  const hostId = hostIdOf(rawHostId);
  const host = d.hosts.list().find((h) => h.id === hostId);
  if (host?.orgId !== orgId || host.managedBy === "config") {
    throw notFound(`org ${orgId} has no host "${hostId}"`);
  }
  return host;
}

const family = (address: string) => (isIP(address) === 6 ? "ipv6" : "ipv4");

function refused(taken: readonly string[]): BlockList {
  const list = new BlockList();
  list.addSubnet("127.0.0.0", 8);
  list.addSubnet("0.0.0.0", 8);
  list.addSubnet("169.254.0.0", 16);
  list.addAddress("::1", "ipv6");
  list.addAddress("::", "ipv6");
  list.addSubnet("fe80::", 10, "ipv6");
  const own = Object.values(networkInterfaces()).flatMap((all) =>
    (all ?? []).map((i) => i.address),
  );
  for (const address of [...own, ...taken].filter((x) => isIP(x) !== 0)) {
    list.addAddress(address, family(address));
  }
  return list;
}

function dockerAddress(dockerHost: string, only?: string): string | null {
  try {
    const u = new URL(dockerHost);
    const fits = only === undefined || u.protocol === only;
    return fits && u.hostname !== "" ? u.hostname.replace(/^\[|\]$/g, "") : null;
  } catch {
    return null;
  }
}

function elsewhere(address: string, list: BlockList): boolean {
  const v = isIP(address);
  if (v === 0 || (v === 6 && /^(::ffff:|64:ff9b:)/i.test(address))) {
    return false;
  }
  return !list.check(address, family(address));
}

function addressesOf(h: { dockerHost: string; upstream: { address: string } }): string[] {
  const docker = dockerAddress(h.dockerHost);
  return docker === null ? [h.upstream.address] : [docker, h.upstream.address];
}

function ownRequest(d: HostRouteDeps, body: unknown, orgId: string) {
  const req = HostRegisterSchema.parse(body);
  if (req.orgId !== null && req.orgId !== orgId) {
    throw unprocessable("the org comes from the path; leave orgId out", { orgId: req.orgId });
  }
  const ssh = dockerAddress(req.dockerHost, "ssh:");
  const others = d.hosts.list().filter((h) => h.orgId !== orgId);
  const taken = refused(others.flatMap(addressesOf));
  if (ssh === null || !elsewhere(ssh, taken) || !elsewhere(req.upstream.address, taken)) {
    throw unprocessable(
      "an org's own host is another machine: dockerHost must be ssh:// to an IP address, and it and upstream.address must not be local to this server or used by a host that is not this org's",
      { field: "dockerHost" },
    );
  }
  if (req.upstream.proxy !== null) {
    throw unprocessable("an org's own host is dialled directly: leave upstream.proxy out", {
      field: "upstream.proxy",
    });
  }
  return { ...req, orgId };
}

export function operatorHostRoutes(api: Hono<AppEnv>, d: HostRouteDeps): void {
  api.get("/operator/orgs/:id/hosts", requirePermission("instance.orgs"), (c) => {
    const org = orgOf(d, c.req.param("id"));
    const hosts = d.hosts.list().filter((h) => h.orgId === org.id);
    return c.json({ hosts: hosts.map(toWire) });
  });

  api.put(PATH, requirePermission("instance.orgs"), async (c) => {
    const org = orgOf(d, c.req.param("id"));
    const hostId = hostIdOf(c.req.param("hostId"));
    const body = await readJson(c);
    const before = d.hosts.get(hostId);
    if (before && (before.orgId !== org.id || before.managedBy === "config")) {
      throw conflict(`host id "${hostId}" is taken by a host that is not this org's`, { hostId });
    }
    const req = ownRequest(d, body, org.id);
    const { host, created } = registerHost(d, c.get("actor"), hostId, req);
    return c.json({ host }, created ? 201 : 200);
  });

  api.post(`${PATH}/drain`, requirePermission("instance.orgs"), (c) => {
    const host = ownedBy(d, orgOf(d, c.req.param("id")).id, c.req.param("hostId"));
    return c.json(drainHost(d, c.get("actor"), host.id, true));
  });

  api.delete(`${PATH}/drain`, requirePermission("instance.orgs"), (c) => {
    const host = ownedBy(d, orgOf(d, c.req.param("id")).id, c.req.param("hostId"));
    return c.json(drainHost(d, c.get("actor"), host.id, false));
  });

  api.delete(PATH, requirePermission("instance.orgs"), (c) => {
    const host = ownedBy(d, orgOf(d, c.req.param("id")).id, c.req.param("hostId"));
    removeHost(d, c.get("actor"), host.id);
    return c.body(null, 204);
  });
}
