export type OrgState = 'active' | 'suspended';

/** One org the signed-in person belongs to; `current` is the one their session acts in. */
export type MyOrg = {
  id: string;
  slug: string;
  name: string;
  home: boolean;
  state: OrgState;
  role: { id: string; name: string };
  current: boolean;
};

export type OrgLimits = {
  storageBytes?: number;
  maxSites?: number;
  maxActive?: number;
  maxAwake?: number;
  maxLifetimeMs?: number;
  memoryBytes?: number;
  maxMembers?: number;
  containers?: boolean;
  buildMinutes?: number;
  randomNames?: boolean;
  previewDomain?: string;
};

export type OrgOverview = {
  org: { id: string; slug: string; name: string; home: boolean; state: OrgState };
  planLabel: string | null;
  limits: OrgLimits | null;
  usage: {
    sites: number;
    apps: number;
    awake: number;
    storageBytes: number;
    members: number;
    buildMinutes: number;
  };
  billingUrl: string | null;
  billing: boolean;
};

export type OrgBillingPlan = {
  id: string;
  name: string;
  price: string;
  includes: string[];
  current: boolean;
};

export type OrgBillingOverview = {
  plan: { id: string; name: string; paid: boolean };
  status: 'active' | 'past_due' | null;
  seats: number | null;
  usage: string[];
  plans: OrgBillingPlan[];
};

export type OrgMember = {
  id: string;
  email: string;
  role: { id: string; name: string };
  disabled: boolean;
  invited: boolean;
  joinedAt: number;
};

export type OrgRoleName = { id: string; name: string; kind: string | null };

export type OrgInvite = {
  id: string;
  email: string;
  role: OrgRoleName;
  invitedBy: string;
  createdAt: number;
  expiresAt: number;
};

export type OrgInviteCreated = {
  invite: OrgInvite;
  link: string;
  mail: { sent: true } | { sent: false; error: string } | null;
};

export type OrgInviteList = { invites: OrgInvite[]; roles: OrgRoleName[] };

export type OrgJoined = { org: { id: string; slug: string; name: string }; role: OrgRoleName };
