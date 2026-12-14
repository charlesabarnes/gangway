import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { installDialogPolyfill } from '../../../testing/dialog-polyfill';
import { render, type Rendered } from '../../../testing/render';
import type { Permission } from '../../core/api.types';
import { HARD_NAVIGATE } from '../../core/auth.guard';
import { AuthService } from '../../core/auth.service';
import type { OrgInvite, OrgMember, OrgOverview, OrgRoleName } from '../../core/org.types';
import { AcceptInvite } from './accept-invite';
import { OrgPage } from './org-page';

const ADA = { id: 'u1', email: 'ada@example.com', role: { id: 'r1', name: 'admin' } };
const ACME: OrgOverview = {
  org: { id: 'acme', slug: 'acme', name: 'Acme', home: false, state: 'active' },
  planLabel: 'Team',
  limits: { maxMembers: 5 },
  usage: { sites: 0, apps: 0, awake: 0, storageBytes: 0, members: 2, buildMinutes: 0 },
  billingUrl: null,
  billing: false,
};
const ROLES: OrgRoleName[] = [
  { id: 'r1', name: 'admin', kind: 'admin' },
  { id: 'r2', name: 'member', kind: 'member' },
  { id: 'r3', name: 'viewer', kind: 'viewer' },
];
const member = (id: string, email: string, role: OrgRoleName): OrgMember => ({
  id,
  email,
  role,
  disabled: false,
  invited: false,
  joinedAt: 1,
});
const MEMBERS = [member('u1', ADA.email, ROLES[0]!), member('u2', 'bea@example.com', ROLES[2]!)];
const INVITE: OrgInvite = {
  id: 'i1',
  email: 'cal@example.com',
  role: ROLES[1]!,
  invitedBy: 'user:u1',
  createdAt: 1,
  expiresAt: 1_800_000_000_000,
};

async function signIn(r: Rendered<unknown>, permissions: Permission[]) {
  const loading = TestBed.inject(AuthService).refresh();
  r.http
    .expectOne('/v1/auth/session')
    .flush({ authenticated: true, setupRequired: false, user: ADA, permissions });
  await loading;
}

async function page(o: { overview?: OrgOverview; permissions?: Permission[] } = {}) {
  const r = await render(OrgPage);
  await signIn(r, o.permissions ?? ['org.read', 'org.members']);
  r.http.expectOne('/v1/org').flush(o.overview ?? ACME);
  r.http.expectOne('/v1/org/members').flush({ members: MEMBERS });
  await r.settle();
  return r;
}

async function managed() {
  const r = await page();
  r.http.expectOne('/v1/org/invites').flush({ invites: [INVITE], roles: ROLES });
  await r.settle();
  return r;
}

const click = async (r: Rendered<unknown>, el: HTMLElement) => {
  el.click();
  await r.settle();
};

describe('managing the people of an org', () => {
  beforeAll(installDialogPolyfill);

  it('offers nothing to change without the permission, or in the home org', async () => {
    const plain = await page({ permissions: ['org.read'] });
    expect(plain.byTestId('invites')).toBeNull();
    expect(plain.byTestId('member-remove')).toBeNull();
    TestBed.resetTestingModule();
    const home = await page({ overview: { ...ACME, org: { ...ACME.org, home: true } } });
    expect(home.byTestId('invites')).toBeNull();
    expect(home.byTestId('member-role')).toBeNull();
  });

  it('lists the open invites, and lets everyone but yourself be re-roled or removed', async () => {
    const r = await managed();
    expect(r.allByTestId('invite-row').map((e) => e.textContent)).toEqual([
      expect.stringContaining('cal@example.com'),
    ]);
    expect(r.allByTestId('member-role')).toHaveLength(1);
    expect(r.allByTestId('member-remove')).toHaveLength(1);
    expect((r.byTestId('invite-role') as HTMLSelectElement).value).toBe('r2');
  });

  it('invites by email and role, and shows the link once', async () => {
    const r = await managed();
    const email = r.byTestId('invite-email') as HTMLInputElement;
    email.value = 'dee@example.com';
    email.dispatchEvent(new Event('input'));
    await r.settle();
    r.byTestId('invite-form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    const sent = r.http.expectOne('/v1/org/invites');
    expect(sent.request.method).toBe('POST');
    expect(sent.request.body).toEqual({ email: 'dee@example.com', roleId: 'r2' });
    const link = 'https://app.example.test/invite#' + 'A'.repeat(43);
    const dee = { ...INVITE, id: 'i2', email: 'dee@example.com' };
    sent.flush({ invite: dee, link, mail: null });
    await r.settle();
    r.http.expectOne('/v1/org/invites').flush({ invites: [INVITE, dee], roles: ROLES });
    await r.settle();
    expect(r.text('invite-link')).toBe(link);
    expect(r.text('invite-made-note')).toContain('Email is not set up');
  });

  it('says why an invite was refused', async () => {
    const r = await managed();
    const email = r.byTestId('invite-email') as HTMLInputElement;
    email.value = 'dee@example.com';
    email.dispatchEvent(new Event('input'));
    await r.settle();
    r.byTestId('invite-form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    r.http
      .expectOne('/v1/org/invites')
      .flush(
        { title: 'conflict', status: 409, detail: "this org's plan allows 5 people" },
        { status: 409, statusText: 'Conflict' },
      );
    await r.settle();
    expect(r.text('invite-error')).toContain('allows 5 people');
    expect(r.byTestId('invite-made')).toBeNull();
  });

  it('keeps showing the link when revoking its invite fails', async () => {
    const r = await managed();
    const email = r.byTestId('invite-email') as HTMLInputElement;
    email.value = 'cal@example.com';
    email.dispatchEvent(new Event('input'));
    await r.settle();
    r.byTestId('invite-form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    const link = 'https://app.example.test/invite#' + 'C'.repeat(43);
    r.http.expectOne('/v1/org/invites').flush({ invite: INVITE, link, mail: null });
    await r.settle();
    r.http.expectOne('/v1/org/invites').flush({ invites: [INVITE], roles: ROLES });
    await r.settle();

    await click(r, r.byTestId('invite-revoke')!);
    r.http
      .expectOne('/v1/org/invites/i1')
      .flush({ title: 'error', status: 500, detail: 'x' }, { status: 500, statusText: 'Error' });
    await r.settle();
    r.http.expectOne('/v1/org/invites').flush({ invites: [INVITE], roles: ROLES });
    await r.settle();
    expect(r.text('invite-link')).toBe(link);

    await click(r, r.byTestId('invite-revoke')!);
    r.http.expectOne('/v1/org/invites/i1').error(new ProgressEvent('error'));
    await r.settle();
    r.http.expectOne('/v1/org/invites').flush({ invites: [], roles: ROLES });
    await r.settle();
    expect(r.byTestId('invite-link')).toBeNull();
  });

  it('drops the link once its invite is revoked', async () => {
    const r = await managed();
    const email = r.byTestId('invite-email') as HTMLInputElement;
    email.value = 'cal@example.com';
    email.dispatchEvent(new Event('input'));
    await r.settle();
    r.byTestId('invite-form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    const link = 'https://app.example.test/invite#' + 'C'.repeat(43);
    r.http.expectOne('/v1/org/invites').flush({ invite: INVITE, link, mail: null });
    await r.settle();
    r.http.expectOne('/v1/org/invites').flush({ invites: [INVITE], roles: ROLES });
    await r.settle();

    await click(r, r.byTestId('invite-revoke')!);
    r.http.expectOne('/v1/org/invites/i1').flush(null);
    await r.settle();
    r.http.expectOne('/v1/org/invites').flush({ invites: [], roles: ROLES });
    await r.settle();
    expect(r.byTestId('invite-link')).toBeNull();
  });

  it('keeps a new link when an older list answers late', async () => {
    const r = await managed();
    await click(r, r.byTestId('invite-revoke')!);
    r.http.expectOne('/v1/org/invites/i1').flush(null);
    await r.settle();
    const older = r.http.expectOne('/v1/org/invites');

    const email = r.byTestId('invite-email') as HTMLInputElement;
    email.value = 'dee@example.com';
    email.dispatchEvent(new Event('input'));
    await r.settle();
    r.byTestId('invite-form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    const link = 'https://app.example.test/invite#' + 'D'.repeat(43);
    const dee = { ...INVITE, id: 'i2', email: 'dee@example.com' };
    r.http
      .expectOne((q) => q.method === 'POST' && q.url === '/v1/org/invites')
      .flush({ invite: dee, link, mail: null });
    await r.settle();
    older.flush({ invites: [], roles: ROLES });
    await r.settle();
    expect(r.text('invite-link')).toBe(link);
    r.http.expectOne('/v1/org/invites').flush({ invites: [dee], roles: ROLES });
    await r.settle();
    expect(r.text('invite-link')).toBe(link);
  });

  it('revokes an invite, changes a role and removes a member', async () => {
    const r = await managed();
    await click(r, r.byTestId('invite-revoke')!);
    const revoked = r.http.expectOne('/v1/org/invites/i1');
    expect(revoked.request.method).toBe('DELETE');
    revoked.flush(null);
    await r.settle();
    r.http.expectOne('/v1/org/invites').flush({ invites: [], roles: ROLES });
    await r.settle();
    expect(r.byTestId('open-invites')).toBeNull();

    const select = r.byTestId('member-role') as HTMLSelectElement;
    select.value = 'r2';
    select.dispatchEvent(new Event('change'));
    const patched = r.http.expectOne('/v1/org/members/u2');
    expect(patched.request.body).toEqual({ roleId: 'r2' });
    patched.flush({ member: member('u2', 'bea@example.com', ROLES[1]!) });
    await r.settle();
    r.http.expectOne('/v1/org/members').flush({ members: MEMBERS });
    await r.settle();

    await click(r, r.byTestId('member-remove')!);
    await click(r, r.byTestId('confirm-ok')!);
    const removed = r.http.expectOne('/v1/org/members/u2');
    expect(removed.request.method).toBe('DELETE');
    removed.flush(null);
    await r.settle();
    r.http.expectOne('/v1/org/members').flush({ members: [MEMBERS[0]!] });
    await r.settle();
    r.http.expectOne('/v1/org').flush(ACME);
    await r.settle();
    expect(r.allByTestId('member-row')).toHaveLength(1);
  });
});

@Component({ template: '' })
class Blank {}

describe('accepting an invitation', () => {
  const TOKEN = 'B'.repeat(43);
  const JOINED = { org: { id: 'acme', slug: 'acme', name: 'Acme' }, role: ROLES[1] };

  async function open(o: { token?: string; signedIn?: boolean } = {}) {
    if (o.token !== '') sessionStorage.clear();
    location.hash = o.token ?? TOKEN;
    const went: string[] = [];
    const r = await render(AcceptInvite, {
      routes: [{ path: 'login', component: Blank }],
      providers: [{ provide: HARD_NAVIGATE, useValue: (url: string) => went.push(url) }],
    });
    r.http
      .expectOne('/v1/auth/session')
      .flush(
        o.signedIn === false
          ? { authenticated: false, setupRequired: false }
          : { authenticated: true, setupRequired: false, user: ADA, permissions: [] },
      );
    await r.settle();
    return { r, went };
  }

  it('takes the token out of the address bar, joins, and offers to switch', async () => {
    const { r, went } = await open();
    expect(location.hash).toBe('');
    const sent = r.http.expectOne('/v1/org/invites/accept');
    expect(sent.request.body).toEqual({ token: TOKEN });
    sent.flush(JOINED);
    await r.settle();
    expect(r.text('joined-org')).toBe('Acme');
    expect(sessionStorage.length).toBe(0);

    await click(r, r.byTestId('switch')!);
    const moved = r.http.expectOne('/v1/session/org');
    expect(moved.request.body).toEqual({ orgId: 'acme' });
    moved.flush({ org: {} });
    await r.settle();
    expect(went).toEqual(['/previews']);
  });

  it('says who is signed in when the invitation is not theirs or is gone', async () => {
    const { r } = await open();
    r.http
      .expectOne('/v1/org/invites/accept')
      .flush(
        { title: 'not found', status: 404, detail: 'x' },
        { status: 404, statusText: 'Not Found' },
      );
    await r.settle();
    expect(r.text('gone')).toContain('ada@example.com');
    expect(r.byTestId('switch')).toBeNull();
  });

  it('keeps the link when the request got no answer, and drops it on a refusal', async () => {
    const lost = await open();
    lost.r.http.expectOne('/v1/org/invites/accept').error(new ProgressEvent('error'));
    await lost.r.settle();
    expect(lost.r.byTestId('gone')).toBeNull();
    expect(sessionStorage.getItem('gw-invite')).toBe(TOKEN);

    TestBed.resetTestingModule();
    const down = await open({ token: '' });
    down.r.http
      .expectOne('/v1/org/invites/accept')
      .flush({ title: 'error', status: 503, detail: 'x' }, { status: 503, statusText: 'Down' });
    await down.r.settle();
    expect(sessionStorage.getItem('gw-invite')).toBe(TOKEN);

    TestBed.resetTestingModule();
    const again = await open({ token: '' });
    const sent = again.r.http.expectOne('/v1/org/invites/accept');
    expect(sent.request.body).toEqual({ token: TOKEN });
    sent.flush(
      { title: 'not found', status: 404, detail: 'x' },
      { status: 404, statusText: 'Not Found' },
    );
    await again.r.settle();
    expect(again.r.byTestId('gone')).not.toBeNull();
    expect(sessionStorage.getItem('gw-invite')).toBeNull();
  });

  it('leaves a later invitation alone when an earlier one is answered', async () => {
    const { r } = await open();
    sessionStorage.setItem('gw-invite', 'later');
    r.http
      .expectOne('/v1/org/invites/accept')
      .flush({ title: 'gone', status: 404, detail: 'x' }, { status: 404, statusText: 'Gone' });
    await r.settle();
    expect(sessionStorage.getItem('gw-invite')).toBe('later');
  });

  it('keeps the link through a sign-in, and asks nothing before it', async () => {
    const { r } = await open({ signedIn: false });
    r.http.expectNone('/v1/org/invites/accept');
    expect(TestBed.inject(Router).url).toBe('/login?returnUrl=%2Finvite');
    expect(sessionStorage.getItem('gw-invite')).toBe(TOKEN);
    sessionStorage.clear();
  });

  it('has nothing to accept without a link', async () => {
    sessionStorage.clear();
    const { r } = await open({ token: '' });
    r.http.expectNone('/v1/org/invites/accept');
    expect(r.byTestId('gone')).not.toBeNull();
  });
});
