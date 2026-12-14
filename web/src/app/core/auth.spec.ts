import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';
import { Router, provideRouter } from '@angular/router';
import { apiInterceptor } from './api.interceptor';
import { HARD_NAVIGATE, anonymousOnly, authGuard, safeReturnUrl, setupOnly } from './auth.guard';
import { AuthService } from './auth.service';
import type { SessionInfo } from './api.types';

@Component({ template: '' })
class Blank {}

const ADA: SessionInfo = {
  authenticated: true,
  setupRequired: false,
  user: { id: 'u1', email: 'ada@example.com', role: { id: 'member', name: 'member' } },
  permissions: ['previews.read', 'previews.destroy'],
};
const ANON: SessionInfo = { authenticated: false, setupRequired: false };
const FIRST_RUN: SessionInfo = { authenticated: false, setupRequired: true };
const HOSTED_FIRST_RUN: SessionInfo = {
  ...FIRST_RUN,
  oidc: { label: 'Sign in with Example' },
  signup: true,
};

const HOSTED: SessionInfo = { ...ANON, oidc: { label: 'Sign in with Example' }, signup: true };
const START = '/v1/auth/oidc/start?next=';

beforeEach(() => sessionStorage.clear());

function setup() {
  const went: string[] = [];
  TestBed.configureTestingModule({
    providers: [
      { provide: HARD_NAVIGATE, useValue: (url: string) => went.push(url) },
      provideRouter([
        { path: 'login', component: Blank, canActivate: [anonymousOnly] },
        { path: 'setup', component: Blank, canActivate: [setupOnly] },
        { path: 'previews', component: Blank, canActivate: [authGuard] },
        { path: 'previews/:id', component: Blank, canActivate: [authGuard] },
        { path: '', pathMatch: 'full', redirectTo: 'previews' },
      ]),
      provideHttpClient(withInterceptors([apiInterceptor])),
      provideHttpClientTesting(),
    ],
  });
  const http = TestBed.inject(HttpTestingController);
  const router = TestBed.inject(Router);
  const auth = TestBed.inject(AuthService);
  const go = async (url: string, session?: SessionInfo) => {
    const nav = router.navigateByUrl(url);
    // The guard asks a few turns after navigateByUrl returns, so poll rather than guess.
    for (let i = 0; session && i < 50; i++) {
      const [asked] = http.match('/v1/auth/session');
      if (asked) {
        asked.flush(session);
        break;
      }
      await new Promise((r) => setTimeout(r));
    }
    await nav;
    return router.url;
  };
  return { http, router, auth, go, went };
}

describe('AuthService', () => {
  it('asks the server once, however many callers want the answer at the same moment', async () => {
    const { auth, http } = setup();
    const all = Promise.all([auth.ensureLoaded(), auth.ensureLoaded(), auth.ensureLoaded()]);
    http.expectOne('/v1/auth/session').flush(ADA);
    await all;
    await auth.ensureLoaded();
    http.verify();
    expect(auth.user()?.email).toBe('ada@example.com');
  });

  it('gates on permissions, not on the role name', async () => {
    const { auth, http } = setup();
    const p = auth.ensureLoaded();
    http.expectOne('/v1/auth/session').flush(ADA);
    await p;
    expect(auth.can('previews.destroy')).toBe(true);
    expect(auth.can('users.manage')).toBe(false);
  });

  it('refresh() picks up a permission the operator took away under an open tab', async () => {
    const { auth, http } = setup();
    const p = auth.ensureLoaded();
    http.expectOne('/v1/auth/session').flush(ADA);
    await p;
    const r = auth.refresh();
    http.expectOne('/v1/auth/session').flush({ ...ADA, permissions: ['previews.read'] });
    await r;
    expect(auth.can('previews.destroy')).toBe(false);
  });

  it('an unreachable server leaves the user anonymous and flagged unreachable', async () => {
    const { auth, http } = setup();
    const p = auth.ensureLoaded();
    http.expectOne('/v1/auth/session').error(new ProgressEvent('error'));
    await p;
    expect(auth.authenticated()).toBe(false);
    expect(auth.unreachable()).toBe(true);
  });

  it('login takes the session from the response; logout clears it even on failure', async () => {
    const { auth, http } = setup();
    const login = auth.login('ada@example.com', 'a long enough passphrase');
    const req = http.expectOne('/v1/auth/login');
    expect(req.request.body).toEqual({
      email: 'ada@example.com',
      password: 'a long enough passphrase',
    });
    req.flush({ user: ADA.authenticated ? ADA.user : null, permissions: ['previews.read'] });
    await login;
    expect(auth.authenticated()).toBe(true);
    expect(auth.can('previews.read')).toBe(true);

    const out = auth.logout();
    http.expectOne('/v1/auth/logout').flush(null, { status: 500, statusText: 'x' });
    await out.catch(() => {});
    expect(auth.authenticated()).toBe(false);
  });
});

const fail = (r: { error(e: ProgressEvent): void }): boolean => {
  r.error(new ProgressEvent('error'));
  return true;
};

describe('guards', () => {
  it('lets a signed-in user through', async () =>
    expect(await setup().go('/previews', ADA)).toBe('/previews'));

  it('sends an anonymous user to login, remembering the page', async () => {
    expect(await setup().go('/previews/01ABC', ANON)).toBe('/login?returnUrl=%2Fpreviews%2F01ABC');
  });

  it('sends every page to setup on first run, the login page too', async () => {
    expect(await setup().go('/previews', FIRST_RUN)).toBe('/setup');
    TestBed.resetTestingModule();
    expect(await setup().go('/login', FIRST_RUN)).toBe('/setup');
  });

  it('where people may sign up, a first run still leaves setup to its link', async () => {
    expect(await setup().go('/setup?token=x', HOSTED_FIRST_RUN)).toBe('/setup?token=x');
    TestBed.resetTestingModule();
    const t = setup();
    await t.go('/previews', HOSTED_FIRST_RUN);
    expect(t.went).toEqual([`${START}%2Fpreviews`]);
  });

  it('where people may sign up, a guarded page goes straight to the provider', async () => {
    const t = setup();
    await t.go('/previews/01ABC', HOSTED);
    expect(t.went).toEqual([`${START}%2Fpreviews%2F01ABC`]);
    expect(t.router.url).not.toContain('/login');
  });

  it('where people may sign up, the root path and a bare /login go to the provider', async () => {
    const root = setup();
    await root.go('/', HOSTED);
    expect(root.went).toEqual([`${START}%2Fpreviews`]);
    TestBed.resetTestingModule();
    sessionStorage.clear();
    const bare = setup();
    await bare.go('/login', HOSTED);
    expect(bare.went).toEqual([`${START}%2F`]);
  });

  it('never hands the provider a returnUrl off this origin', async () => {
    const t = setup();
    await t.go('/login?returnUrl=%2F%2Fevil.example', HOSTED);
    expect(t.went).toEqual([`${START}%2F`]);
  });

  it('/login?create=1 goes to the provider asking for a new account', async () => {
    const t = setup();
    await t.go('/login?create=1', HOSTED);
    expect(t.went).toEqual([`${START}%2F&prompt=create`]);
  });

  it.each([
    ['after signing out', '/login?signed-out=1'],
    ['when the password form is asked for', '/login?password=1'],
    ['when the provider refused', '/login?sso=no-account'],
    ['when the provider failed', '/login?sso=failed&returnUrl=%2Fpreviews'],
    ['when the provider is rate-limited', '/login?sso=rate-limited&create=1'],
  ])('where people may sign up, the card stays %s', async (_why, url) => {
    const t = setup();
    expect(await t.go(url, HOSTED)).toBe(url);
    expect(t.went).toEqual([]);
  });

  it('a second trip to the provider moments after the first shows the card instead', async () => {
    const first = setup();
    await first.go('/previews', HOSTED);
    expect(first.went.length).toBe(1);
    TestBed.resetTestingModule();
    const again = setup();
    expect(await again.go('/previews', HOSTED)).toBe('/login?returnUrl=%2Fpreviews');
    expect(again.went).toEqual([]);
  });

  it('with sign-up off, or no provider, nobody is sent anywhere but the card', async () => {
    const off: SessionInfo = { ...ANON, oidc: { label: 'Sign in with Example' } };
    for (const info of [off, { ...ANON, signup: true }, ANON]) {
      const t = setup();
      expect(await t.go('/previews', info)).toBe('/login?returnUrl=%2Fpreviews');
      expect(await t.go('/login?create=1')).toBe('/login?create=1');
      expect(t.went).toEqual([]);
      TestBed.resetTestingModule();
    }
  });

  it('when the session cannot be fetched, the card shows and nothing redirects', async () => {
    const t = setup();
    const nav = t.router.navigateByUrl('/previews');
    for (let i = 0; i < 50 && t.http.match('/v1/auth/session').every((r) => !fail(r)); i++)
      await new Promise((r) => setTimeout(r));
    await nav;
    expect(t.router.url).toBe('/login?returnUrl=%2Fpreviews');
    expect(t.went).toEqual([]);
  });

  it('a sign-up flag with no provider still sends a first run to setup', async () => {
    const info: SessionInfo = { authenticated: false, setupRequired: true, signup: true };
    expect(await setup().go('/previews', info)).toBe('/setup');
  });

  it('the login page sends a signed-in user onward, to a safe returnUrl only', async () => {
    expect(await setup().go('/login?returnUrl=%2Fpreviews%2F01ABC', ADA)).toBe('/previews/01ABC');
    TestBed.resetTestingModule();
    expect(await setup().go('/login?returnUrl=%2F%2Fevil.example', ADA)).toBe('/previews');
  });

  it('setup exists exactly while there are no accounts', async () => {
    expect(await setup().go('/setup?token=x', FIRST_RUN)).toBe('/setup?token=x');
    TestBed.resetTestingModule();
    expect(await setup().go('/setup?token=x', ANON)).toBe('/login');
    TestBed.resetTestingModule();
    expect(await setup().go('/setup?token=x', ADA)).toBe('/previews');
  });
});

describe('safeReturnUrl', () => {
  it.each([
    ['/previews/01ABC', '/previews/01ABC'],
    ['/previews?state=awake', '/previews?state=awake'],
    ['//evil.example', '/'],
    ['https://evil.example', '/'],
    ['/\\evil.example', '/'],
    ['javascript:alert(1)', '/'],
    ['', '/'],
    [null, '/'],
    ['/login', '/'],
    ['/login?returnUrl=/login', '/'],
    ['/setup?token=x', '/'],
  ])('%s -> %s', (raw, want) => expect(safeReturnUrl(raw)).toBe(want));
});

describe('apiInterceptor', () => {
  const loggedInAt = async (url: string) => {
    const t = setup();
    await t.go(url, ADA);
    return { ...t, client: TestBed.inject(HttpClient) };
  };

  it('a 401 from the API ends the session and goes to login, remembering the page', async () => {
    const t = await loggedInAt('/previews/01ABC');
    t.client.get('/v1/previews/01ABC').subscribe({ error: () => {} });
    t.http
      .expectOne('/v1/previews/01ABC')
      .flush({ title: 'unauthorized' }, { status: 401, statusText: 'x' });
    await new Promise((r) => setTimeout(r));
    expect(t.auth.authenticated()).toBe(false);
    // The login page asks again what it may offer: the old session did not say.
    t.http.expectOne('/v1/auth/session').flush({ authenticated: false, setupRequired: false });
    await new Promise((r) => setTimeout(r));
    expect(t.router.url).toBe('/login?returnUrl=%2Fpreviews%2F01ABC');
  });

  it('a 401 from /v1/auth/login is a wrong password, not a lost session', async () => {
    const t = await loggedInAt('/previews');
    t.client.post('/v1/auth/login', {}).subscribe({ error: () => {} });
    t.http
      .expectOne('/v1/auth/login')
      .flush({ title: 'unauthorized' }, { status: 401, statusText: 'x' });
    await new Promise((r) => setTimeout(r));
    expect(t.auth.authenticated()).toBe(true);
    expect(t.router.url).toBe('/previews');
  });

  it('a 403 keeps the session', async () => {
    const t = await loggedInAt('/previews');
    t.client.delete('/v1/previews/x').subscribe({ error: () => {} });
    t.http
      .expectOne('/v1/previews/x')
      .flush({ title: 'forbidden' }, { status: 403, statusText: 'x' });
    await new Promise((r) => setTimeout(r));
    expect(t.auth.authenticated()).toBe(true);
    expect(t.router.url).toBe('/previews');
  });

  it('adds no CSRF header, since the server checks Origin', async () => {
    const t = await loggedInAt('/previews');
    t.client.post('/v1/tokens', {}).subscribe();
    const req = t.http.expectOne('/v1/tokens');
    expect(req.request.headers.keys().filter((k) => /csrf|xsrf/i.test(k))).toEqual([]);
    req.flush({});
  });
});
