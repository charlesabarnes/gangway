import type { Hono } from "hono";
import type { Host } from "@gangway/shared/domain";
import {
  HostIdSchema,
  HostRegisterSchema,
  type HostRegisterRequest,
} from "@gangway/shared/hosts-api";
import type { AuditSink } from "../../audit/audit.ts";
import type { Actor } from "../../auth/actor.ts";
import type { HostsRepo } from "../../db/repos/hosts.ts";
import type { OrgsRepo } from "../../db/repos/orgs.ts";
import type { PreviewsRepo } from "../../db/repos/previews.ts";
import { badRequest, conflict, notFound, unprocessable } from "../../errors.ts";
import { redactString } from "../../logger.ts";
import { containersOn, endpointOf } from "../../scheduler/placement.ts";
import { acrossOrgs } from "../../tenancy/scope.ts";
import type { AppEnv } from "../env.ts";
import { readJson } from "../problem.ts";
import { requirePermission } from "../middleware/auth.ts";

export type HostRouteDeps = {
  hosts: HostsRepo;
  orgs: Pick<OrgsRepo, "get">;
  previews: Pick<PreviewsRepo, "list">;
  audit: AuditSink;
};

// Everything up to a URL's last @ may be a login, however short or oddly written.
const withoutLogin = (s: string) => {
  const start = s.indexOf("//");
  const at = s.lastIndexOf("@");
  const path = /^(unix|npipe):/i.test(s);
  return redactString(
    path || start === -1 || at < start ? s : `${s.slice(0, start)}//[redacted]${s.slice(at)}`,
  );
};

export const toWire = (h: Host) => ({
  ...h,
  dockerHost: withoutLogin(h.dockerHost),
  upstream: { ...h.upstream, proxy: h.upstream.proxy && withoutLogin(h.upstream.proxy) },
});

const moves = (h: Host, req: HostRegisterRequest) => endpointOf(h) !== endpointOf(req);

export const hostIdOf = (raw: string) => {
  const id = HostIdSchema.safeParse(raw);
  if (!id.success) {
    throw badRequest(`bad host id: ${raw}`);
  }
  return id.data;
};

const inService = (d: HostRouteDeps, id: string) => {
  const h = d.hosts.list().find((x) => x.id === id);
  if (!h) {
    throw notFound(`no such host: ${id}`);
  }
  return h;
};

const runningOn = (d: HostRouteDeps, id: string) =>
  containersOn(acrossOrgs(() => d.previews.list({ hostId: id })));

export function registerHost(d: HostRouteDeps, actor: Actor, id: string, req: HostRegisterRequest) {
  const { hosts } = d;
  const before = hosts.get(id);
  if (before?.managedBy === "config" && hosts.list().some((h) => h.id === id)) {
    throw conflict(`host "${id}" is named in the config file; change it there`, { hostId: id });
  }
  if (req.orgId !== null && !d.orgs.get(req.orgId)) {
    throw unprocessable(`no such org: ${req.orgId}`, { orgId: req.orgId });
  }
  if (before && moves(before, req) && runningOn(d, id) > 0) {
    throw conflict(
      `host "${id}" still runs previews; drain it and wait before changing where it is or whose`,
      { hostId: id },
    );
  }
  const clash = hosts.named(req.name);
  if (clash && clash.id !== id) {
    throw conflict(`host "${clash.id}" already has the name ${req.name}`, { hostId: clash.id });
  }
  const host = hosts.upsert({ id, ...req, managedBy: "api" });
  d.audit.record(actor, "host.registered", id, {
    old: before ? toWire(before) : null,
    new: toWire(host),
  });
  return { host: toWire(host), created: !before };
}

export function drainHost(d: HostRouteDeps, actor: Actor, id: string, draining: boolean) {
  inService(d, id);
  d.hosts.setDraining(id, draining);
  d.audit.record(actor, draining ? "host.drained" : "host.undrained", id);
  const host = toWire(inService(d, id));
  return draining ? { host, previews: runningOn(d, id) } : { host };
}

export function removeHost(d: HostRouteDeps, actor: Actor, id: string): void {
  const host = inService(d, id);
  if (host.managedBy === "config") {
    throw conflict(`host "${id}" is named in the config file; remove it there`, { hostId: id });
  }
  const running = runningOn(d, id);
  if (running > 0) {
    throw conflict(`host "${id}" still runs ${running} preview(s); drain it and wait`, {
      hostId: id,
      previews: running,
    });
  }
  d.hosts.remove(id);
  d.audit.record(actor, "host.removed", id, { old: toWire(host) });
}

export function hostRoutes(api: Hono<AppEnv>, d: HostRouteDeps): void {
  api.get("/hosts", requirePermission("hosts.read"), (c) =>
    c.json({ hosts: d.hosts.list().map(toWire) }),
  );

  api.put("/hosts/:id", requirePermission("hosts.manage"), async (c) => {
    const id = hostIdOf(c.req.param("id"));
    const req = HostRegisterSchema.parse(await readJson(c));
    const { host, created } = registerHost(d, c.get("actor"), id, req);
    return c.json({ host }, created ? 201 : 200);
  });

  api.post("/hosts/:id/drain", requirePermission("hosts.manage"), (c) =>
    c.json(drainHost(d, c.get("actor"), hostIdOf(c.req.param("id")), true)),
  );

  api.delete("/hosts/:id/drain", requirePermission("hosts.manage"), (c) =>
    c.json(drainHost(d, c.get("actor"), hostIdOf(c.req.param("id")), false)),
  );

  // Refused while a preview still runs there; the autoscaler drains first, then waits for none.
  api.delete("/hosts/:id", requirePermission("hosts.manage"), (c) => {
    removeHost(d, c.get("actor"), hostIdOf(c.req.param("id")));
    return c.body(null, 204);
  });
}
