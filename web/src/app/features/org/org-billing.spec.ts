import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { render } from '../../../testing/render';
import { HARD_NAVIGATE } from '../../core/auth.guard';
import type { OrgBillingOverview, OrgOverview } from '../../core/org.types';
import { BILLING_RECHECK_MS } from './org-billing';
import { OrgPage } from './org-page';

const ACME: OrgOverview = {
  org: { id: 'acme', slug: 'acme', name: 'Acme', home: false, state: 'active' },
  planLabel: 'Free',
  limits: { maxSites: 3 },
  usage: { sites: 1, apps: 0, awake: 0, storageBytes: 0, members: 1, buildMinutes: 0 },
  billingUrl: 'https://cloud.gangway.sh/billing',
  billing: true,
};
const FREE: OrgBillingOverview = {
  plan: { id: 'free', name: 'Free', paid: false },
  status: null,
  seats: null,
  usage: [],
  plans: [
    { id: 'free', name: 'Free', price: '$0', includes: ['3 sites'], current: true },
    { id: 'pro', name: 'Pro', price: '$12 a month', includes: ['App previews'], current: false },
    { id: 'team', name: 'Team', price: '$40 a month', includes: ['10 seats'], current: false },
  ],
};
const TEAM: OrgBillingOverview = {
  plan: { id: 'team', name: 'Team', paid: true },
  status: 'active',
  seats: 4,
  usage: ['4 of 10 seats in use', 'Renews on 1 January'],
  plans: FREE.plans.map((p) => ({ ...p, current: p.id === 'team' })),
};
const PLAN = '/v1/org/billing/plan';
const tick = () => new Promise((done) => setTimeout(done, 5));

async function page(o: { overview?: OrgOverview; query?: Record<string, string> } = {}) {
  const went: string[] = [];
  const r = await render(OrgPage, {
    providers: [
      { provide: HARD_NAVIGATE, useValue: (url: string) => went.push(url) },
      { provide: BILLING_RECHECK_MS, useValue: 0 },
      {
        provide: ActivatedRoute,
        useValue: { snapshot: { queryParamMap: convertToParamMap(o.query ?? {}) } },
      },
    ],
  });
  r.http.expectOne('/v1/org').flush(o.overview ?? ACME);
  r.http.expectOne('/v1/org/members').flush({ members: [] });
  await r.settle();
  return { ...r, went };
}

async function billed(billing: OrgBillingOverview, query?: Record<string, string>) {
  const r = await page(query ? { query } : {});
  r.http.expectOne('/v1/org/billing').flush(billing);
  await r.settle();
  return r;
}

const tiles = (r: { allByTestId(id: string): HTMLElement[] }) =>
  r.allByTestId('billing-tile').map((tile) =>
    Array.from(tile.querySelectorAll('span'))
      .filter((s) => s.childElementCount === 0)
      .map((s) => s.textContent.trim())
      .join(' | '),
  );

describe('the plan section of the org page', () => {
  it('is not there, and asks for nothing, where billing is off', async () => {
    const r = await page({ overview: { ...ACME, billing: false } });
    expect(r.byTestId('billing')).toBeNull();
    expect(r.text('usage-heading')).toBe('Plan');
    expect(r.byTestId('manage-plan')).not.toBeNull();
    r.http.expectNone('/v1/org/billing');
  });

  it('offers the plans of a free org and goes to payment for the chosen one', async () => {
    const r = await billed(FREE);
    expect(r.byTestId('manage-plan')).toBeNull();
    expect(r.text('usage-heading')).toBe('Usage');
    expect(r.text('billing-plan')).toBe('Free');
    expect(r.byTestId('billing-past-due')).toBeNull();
    expect(r.byTestId('billing-manage')).toBeNull();
    expect(tiles(r)).toEqual([
      'Free | Current | $0 | 3 sites',
      'Pro | $12 a month | App previews',
      'Team | $40 a month | 10 seats',
    ]);
    const pressed = () => r.allByTestId('billing-tile').map((e) => e.getAttribute('aria-pressed'));
    expect(pressed()).toEqual(['false', 'true', 'false']);
    r.allByTestId('billing-tile')[2]!.click();
    await r.settle();
    expect(pressed()).toEqual(['false', 'false', 'true']);

    r.byTestId('billing-pay')!.click();
    const req = r.http.expectOne(PLAN);
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual({ plan: 'team' });
    req.flush({ url: 'https://pay.example.com/c/1' });
    await r.settle();
    expect(r.went).toEqual(['https://pay.example.com/c/1']);
  });

  it('shows what a paid plan holds and one way to change or cancel it', async () => {
    const r = await billed(TEAM);
    expect(r.text('billing-plan')).toBe('Team');
    expect(r.text('billing-seats')).toBe('4');
    expect(r.allByTestId('billing-usage').map((e) => e.textContent.trim())).toEqual(TEAM.usage);
    expect(r.text('billing-includes')).toBe('10 seats');
    expect(r.allByTestId('billing-tile')).toEqual([]);
    expect(r.byTestId('billing-pay')).toBeNull();

    r.byTestId('billing-manage')!.click();
    const req = r.http.expectOne(PLAN);
    expect(req.request.body).toEqual({});
    req.flush({ url: 'https://pay.example.com/portal' });
    await r.settle();
    expect(r.went).toEqual(['https://pay.example.com/portal']);
  });

  it('flags a plan whose payment is past due', async () => {
    const r = await billed({ ...TEAM, status: 'past_due' });
    expect(r.text('billing-past-due')).toBe('Past due');
  });

  it('shows why payment could not start, and lets the person try again', async () => {
    const r = await billed(FREE);
    r.byTestId('billing-pay')!.click();
    r.http
      .expectOne(PLAN)
      .flush(
        { status: 502, detail: 'the billing service did not answer; try again in a moment' },
        { status: 502, statusText: 'Bad Gateway' },
      );
    await r.settle();
    expect(r.text('billing-error')).toContain('did not answer');
    expect(r.went).toEqual([]);
    expect((r.byTestId('billing-pay') as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows the provider failure in place of the plan', async () => {
    const r = await page();
    r.http
      .expectOne('/v1/org/billing')
      .flush(
        { status: 409, detail: 'sign in through the sign-in provider' },
        { status: 409, statusText: 'Conflict' },
      );
    await r.settle();
    expect(r.byTestId('billing-load-error')!.textContent).toContain('sign-in provider');
    expect(r.byTestId('billing-pay')).toBeNull();
  });

  it('thanks the person back from payment and reads the plan again', async () => {
    const r = await billed(FREE, { billing: 'done' });
    expect(r.text('billing-thanks')).toBe('Thank you. The new plan is on within a minute.');
    await tick();
    r.http.expectOne('/v1/org/billing').flush(TEAM);
    r.http.expectOne('/v1/org').flush({ ...ACME, planLabel: 'Team' });
    await r.settle();
    expect(r.text('billing-plan')).toBe('Team');
    expect(r.text('plan-label')).toBe('Team');
  });

  it('back from payment, a first read that fails is tried again', async () => {
    const r = await page({ query: { billing: 'done' } });
    r.http
      .expectOne('/v1/org/billing')
      .flush({ title: 'bad gateway', detail: 'x' }, { status: 502, statusText: 'x' });
    await r.settle();
    await tick();
    r.http.expectOne('/v1/org/billing').flush(TEAM);
    r.http.expectOne('/v1/org').flush({ ...ACME, planLabel: 'Team' });
    await r.settle();
    expect(r.text('billing-plan')).toBe('Team');
  });

  it('an answer that comes after the person left the page sends them nowhere', async () => {
    const r = await billed(FREE);
    r.byTestId('billing-pay')!.click();
    const pending = r.http.expectOne(PLAN);
    r.fixture.destroy();
    pending.flush({ url: 'https://pay.example/c/1' });
    await new Promise((done) => setTimeout(done));
    expect(r.went).toEqual([]);
  });

  it('says no thanks on an ordinary visit', async () => {
    const r = await billed(FREE);
    expect(r.byTestId('billing-thanks')).toBeNull();
  });
});
