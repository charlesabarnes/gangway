import type { Permission, Scope } from './api.types';

/** A thing the org's plan does not include: running app containers, taking the watermark off. */
export type PlanFeature = 'containers' | 'removeWatermark';

export type SessionUser = { id: string; email: string; role: { id: string; name: string } };

/** The session before anyone signs in: what the login page may offer. */
export type AnonymousSession = {
  authenticated: false;
  setupRequired: boolean;
  passwordReset?: boolean;
  oidc?: { label: string } | null;
  passwords?: boolean;
  signup?: boolean;
};

export type SessionInfo =
  | AnonymousSession
  | {
      authenticated: true;
      setupRequired: false;
      passwords?: boolean;
      accountUrl?: string;
      heldBack?: PlanFeature[];
      user?: SessionUser;
      token?: { id: string; scopes: Scope[] };
      permissions: Permission[];
    };

export type LoginResponse = { user: SessionUser; permissions: Permission[] };
