import type { Host } from "@gangway/shared/domain";
import { AppError, errorMessage } from "../errors.ts";
import { verifyDaemon, type DockerClients } from "./client.ts";
import {
  composeCapture,
  composeEnv,
  engineEnv,
  runCompose,
  type ComposeEvent,
  type ComposeResult,
} from "./compose.ts";
import { DockerGuardError, daemonEngine } from "./guard.ts";
import type { EgressGuard } from "../hosts/egress.ts";

export type ComposeTarget = Pick<Host, "id" | "dockerHost" | "expectName" | "runtime" | "egress">;

export type ComposeRunOpts = {
  cwd: string;
  signal?: AbortSignal | undefined;
  env?: Record<string, string> | undefined;
};

export type ComposeRunner = {
  stream(argv: string[], host: ComposeTarget, o: ComposeRunOpts): AsyncIterable<ComposeEvent>;
  capture(argv: string[], host: ComposeTarget, o: ComposeRunOpts): Promise<ComposeResult>;
};

export function createComposeRunner(
  clients: DockerClients,
  onHostState?: (hostId: string, ok: boolean, error: string | null) => void,
  egress?: Pick<EgressGuard, "ensure">,
): ComposeRunner {
  const preflight = (host: ComposeTarget) => async () => {
    try {
      const { info } = await verifyDaemon(clients.for(host), host);
      clients.sawInfo(host.id, info);
      await egress?.ensure(host);
      onHostState?.(host.id, true, null);
      return engineEnv(daemonEngine(info));
    } catch (e) {
      if (e instanceof DockerGuardError) {
        throw e;
      }
      const message = errorMessage(e);
      onHostState?.(host.id, false, message);
      throw new AppError("unavailable", `host "${host.id}" is unreachable: ${message}`, {
        hostId: host.id,
      });
    }
  };
  const opts = (host: ComposeTarget, o: ComposeRunOpts) => ({
    dockerHost: host.dockerHost,
    cwd: o.cwd,
    signal: o.signal,
    preflight: preflight(host),
    ...(o.env ? { env: composeEnv({ dockerHost: host.dockerHost, extra: o.env }) } : {}),
  });
  return {
    stream: (argv, host, o) => runCompose(argv, opts(host, o)),
    capture: (argv, host, o) => composeCapture(argv, opts(host, o)),
  };
}
