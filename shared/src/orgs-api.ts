import { z } from "zod";
import { email } from "./accounts-api.ts";

const count = z.int().min(0);

/** What an org may use; a key left out has no limit. Plans are this data, never names in code. */
export const OrgLimitsSchema = z.strictObject({
  storageBytes: count.optional(),
  maxSites: count.optional(),
  maxActive: count.optional(),
  maxAwake: count.optional(),
  maxLifetimeMs: count.optional(),
  memoryBytes: count.optional(),
  maxMembers: count.optional(),
  containers: z.boolean().optional(),
  buildMinutes: count.optional(),
  /** gangway picks every preview hostname at random: no word the deployer chose is in the address. */
  randomNames: z.boolean().optional(),
  previewDomain: z.string().min(1).max(253).optional(),
  /** False keeps the gangway watermark on every preview of the org: nobody there switches it off. */
  removeWatermark: z.boolean().optional(),
});
export type OrgLimits = z.infer<typeof OrgLimitsSchema>;

export type OrgState = "active" | "suspended";

/** It ends every preview hostname in the org, so short, and plain enough never to collide. */
export const OrgCreateSchema = z.strictObject({
  slug: z.string().regex(/^[a-z0-9]{1,20}$/, "lowercase letters and digits, at most 20"),
  name: z.string().trim().min(1).max(64),
});
export type OrgCreateRequest = z.infer<typeof OrgCreateSchema>;

export const OrgLimitsChangeSchema = z.strictObject({
  planLabel: z.string().trim().min(1).max(64).nullable().optional(),
  limits: OrgLimitsSchema,
});

export type OrgLimitsChange = z.infer<typeof OrgLimitsChangeSchema>;

export type Org = {
  id: string;
  slug: string;
  name: string;
  home: boolean;
  state: OrgState;
  createdAt: number;
  updatedAt: number;
};

export type OrgSeats = Org & { members: number };

export const SuspendSchema = z.strictObject({
  reason: z.string().trim().min(1).max(500),
});

export const TakedownSchema = z.strictObject({
  reason: z.string().trim().min(1).max(500),
  /** Blocked and put to sleep, not destroyed: lifting the takedown brings it back. */
  keep: z.boolean().optional(),
});

export type OperatorPreview = {
  id: string;
  orgId: string;
  name: string;
  state: string;
  hostnames: string[];
  updatedAt: number;
};

/** A hostname the operator took down: it answers 410 until lifted. */
export type Takedown = {
  hostname: string;
  previewId: string;
  orgId: string;
  reason: string;
  createdBy: string;
  createdAt: number;
};

export type PersonDeleted = {
  user: { id: string };
  orgsDeleted: { id: string; slug: string }[];
  orgsLeft: { id: string; slug: string; admins: number }[];
  previewsDeleted: number;
};

export type OrgDeleted = {
  org: { id: string; slug: string };
  previewsDeleted: number;
};

export type MyOrg = {
  id: string;
  slug: string;
  name: string;
  home: boolean;
  state: OrgState;
  role: { id: string; name: string };
  current: boolean;
};

export const SwitchOrgSchema = z.strictObject({ orgId: z.string().min(1).max(64) });

export type OrgMember = {
  id: string;
  email: string;
  role: { id: string; name: string; kind: string | null };
  disabled: boolean;
  invited: boolean;
  joinedAt: number;
};

/** The current org as its own people see it: what the plan allows next to what is in use. */
export type OrgOverview = {
  org: Pick<Org, "id" | "slug" | "name" | "home" | "state">;
  planLabel: string | null;
  limits: OrgLimits | null;
  usage: OrgUsage;
  billingUrl: string | null;
  billing: boolean;
};

export const BillingOverviewSchema = z.object({
  plan: z.object({ id: z.string(), name: z.string(), paid: z.boolean() }),
  status: z.enum(["active", "past_due"]).nullable(),
  seats: z.number().nullable(),
  usage: z.array(z.string()),
  plans: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      price: z.string(),
      includes: z.array(z.string()),
      current: z.boolean(),
    }),
  ),
});
export type BillingOverview = z.infer<typeof BillingOverviewSchema>;

export const BillingPlanSchema = z.strictObject({ plan: z.string().min(1).max(128).optional() });
export const BillingRedirectSchema = z.object({ url: z.url({ protocol: /^https$/ }) });
export type BillingRedirect = z.infer<typeof BillingRedirectSchema>;

export type OrgUsage = {
  sites: number;
  apps: number;
  awake: number;
  storageBytes: number;
  members: number;
  buildMinutes: number;
};

export type OperatorMember = OrgMember & { identities: { issuer: string; subject: string }[] };

const roleId = z.string().min(1).max(64);

export const InviteCreateSchema = z.strictObject({ email, roleId });
export const InviteAcceptSchema = z.strictObject({ token: z.string().min(1).max(128) });
export const MemberRoleSchema = z.strictObject({ roleId });

export type OrgRoleName = { id: string; name: string; kind: string | null };

/** An invitation nobody has accepted yet. Its link is shown once, when it is made. */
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
