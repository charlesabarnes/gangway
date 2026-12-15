import type { Actor } from "../auth/actor.ts";
import { conflict, notFound } from "../errors.ts";
import type { DeletePersonDeps } from "./delete-person.ts";

type LockDeps = Pick<DeletePersonDeps, "users" | "sessions" | "audit" | "revokeGrants">;

export function lockPerson(
  d: LockDeps,
  actor: Actor,
  userId: string,
  locked: boolean,
): { user: { id: string; disabled: boolean } } {
  const user = d.users.get(userId);
  if (!user) {
    throw notFound(`no such user: ${userId}`);
  }
  if (d.users.memberships(userId).some((m) => m.org.home)) {
    throw conflict("this person is in the home org, which runs the server; disable them there");
  }
  if (locked && !user.disabled) {
    d.users.update(userId, { disabled: true });
  }
  if (locked || user.disabled) {
    d.sessions.deleteForUser(userId);
    d.revokeGrants?.(userId);
  }
  if (!locked && user.disabled) {
    d.users.update(userId, { disabled: false });
  }
  if (user.disabled !== locked) {
    d.audit.record(actor, locked ? "user.locked" : "user.unlocked", userId);
  }
  return { user: { id: userId, disabled: locked } };
}
