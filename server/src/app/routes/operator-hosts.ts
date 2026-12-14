import type { Hono } from "hono";
import { HostRegisterSchema } from "@gangway/shared/hosts-api";
import { HOME_ORG_ID } from "../../db/repos/orgs.ts";
import { parseDockerHost } from "../../docker/parse.ts";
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

function overSsh(dockerHost: string): boolean {
  try {
    return parseDockerHost(dockerHost).protocol === "ssh";
  } catch {
    return false;
  }
}

function ownRequest(body: unknown, orgId: string) {
  const req = HostRegisterSchema.parse(body);
  if (req.orgId !== null && req.orgId !== orgId) {
    throw unprocessable("the org comes from the path; leave orgId out", { orgId: req.orgId });
  }
  if (!overSsh(req.dockerHost)) {
    throw unprocessable("an org's own host is reached over ssh: dockerHost must be ssh://", {
      field: "dockerHost",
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
    const req = ownRequest(await readJson(c), org.id);
    const before = d.hosts.get(hostId);
    if (before && (before.orgId !== org.id || before.managedBy === "config")) {
      throw conflict(`host id "${hostId}" is taken by a host that is not this org's`, { hostId });
    }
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
