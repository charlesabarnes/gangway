import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { render, type Rendered } from '../../../testing/render';
import { HARD_NAVIGATE } from '../../core/auth.guard';
import { AuthService } from '../../core/auth.service';
import { Login } from './login';
import { Setup } from './setup';

@Component({ template: '' })
class Blank {}

const USER = { id: 'u1', email: 'ada@example.com', role: { id: 'admin', name: 'admin' } };
const ROUTES = [
  { path: 'previews/:id', component: Blank },
  { path: '', component: Blank },
];

const routeWith = (query: Record<string, string>) => ({
  provide: ActivatedRoute,
  useValue: { snapshot: { queryParamMap: convertToParamMap(query) } },
});

function type(r: Rendered<unknown>, id: string, value: string): void {
  const input = r.byTestId(id) as HTMLInputElement;
  input.value = value;
  input.dispatchEvent(new Event('input'));
}
const submit = async (r: Rendered<unknown>) => {
  r.el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
  await r.settle();
};

describe('Login', () => {
  const open = (query: Record<string, string> = {}) =>
    render(Login, { routes: ROUTES, providers: [routeWith(query)] });

  it('logs in and goes where the person was headed', async () => {
    const r = await open({ returnUrl: '/previews/01ABC' });
    type(r, 'email', '  ada@example.com ');
    type(r, 'password', 'a long enough passphrase');
    await submit(r);
    const req = r.http.expectOne('/v1/auth/login');
    expect(req.request.body).toEqual({
      email: 'ada@example.com',
      password: 'a long enough passphrase',
    });
    req.flush({ user: USER, permissions: ['previews.read'] });
    await r.settle();
    await r.settle();
    expect(TestBed.inject(Router).url).toBe('/previews/01ABC');
  });

  it("returns to a private preview's gate with a real navigation, not the router", async () => {
    const went: string[] = [];
    const gate = '/v1/auth/gate?host=shop.preview.example.dev&to=%2Forders%2F42';
    const r = await render(Login, {
      routes: ROUTES,
      providers: [
        routeWith({ returnUrl: gate }),
        { provide: HARD_NAVIGATE, useValue: (u: string) => went.push(u) },
      ],
    });
    type(r, 'email', 'ada@example.com');
    type(r, 'password', 'a long enough passphrase');
    await submit(r);
    r.http
      .expectOne('/v1/auth/login')
      .flush({ user: USER, permissions: ['previews.view_private'] });
    await r.until(() => went.length > 0, 'the hard navigation');
    expect(went).toEqual([gate]);
    expect(TestBed.inject(Router).url).toBe('/');
  });

  it('never follows a returnUrl off this origin', async () => {
    const r = await open({ returnUrl: '//evil.example/steal' });
    type(r, 'email', 'ada@example.com');
    type(r, 'password', 'a long enough passphrase');
    await submit(r);
    r.http.expectOne('/v1/auth/login').flush({ user: USER, permissions: [] });
    await r.settle();
    await r.settle();
    expect(TestBed.inject(Router).url).toBe('/');
  });

  it('a 401 shows the one message for every failure and clears the password', async () => {
    const r = await open();
    type(r, 'email', 'ada@example.com');
    type(r, 'password', 'not the password');
    await submit(r);
    r.http
      .expectOne('/v1/auth/login')
      .flush(
        { title: 'unauthorized', detail: 'wrong email or password' },
        { status: 401, statusText: 'x' },
      );
    await r.settle();
    expect(r.text('error')).toBe('Wrong email or password.');
    expect((r.byTestId('password') as HTMLInputElement).value).toBe('');
    expect((r.byTestId('email') as HTMLInputElement).value).toBe('ada@example.com');
  });

  it('a lockout disables the button and counts down from Retry-After', async () => {
    // Only intervals are faked because the render helpers wait on real timeouts.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const r = await open();
      type(r, 'email', 'ada@example.com');
      type(r, 'password', 'x');
      await submit(r);
      r.http
        .expectOne('/v1/auth/login')
        .flush(
          { title: 'rate limited', retryAfter: 90 },
          { status: 429, statusText: 'x', headers: { 'retry-after': '90' } },
        );
      await r.settle();
      const button = r.byTestId('submit') as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      expect(r.text('submit')).toBe('Try again in 1m 30s');

      vi.advanceTimersByTime(31_000);
      r.fixture.detectChanges();
      expect(r.text('submit')).toBe('Try again in 59s');

      type(r, 'password', 'y');
      await submit(r);
      r.http.expectNone('/v1/auth/login');

      vi.advanceTimersByTime(60_000);
      r.fixture.detectChanges();
      expect(button.disabled).toBe(false);
      expect(r.text('submit')).toBe('Log in');
      expect(r.byTestId('error')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('an empty form asks the server nothing', async () => {
    const r = await open();
    await submit(r);
    r.http.expectNone('/v1/auth/login');
    expect(r.text('error')).toBe('Enter your email and password.');
  });

  it('an unexpected failure shows the request id', async () => {
    const r = await open();
    type(r, 'email', 'ada@example.com');
    type(r, 'password', 'x');
    await submit(r);
    r.http
      .expectOne('/v1/auth/login')
      .flush(
        { title: 'internal', detail: 'internal error', requestId: '01REQ' },
        { status: 500, statusText: 'x' },
      );
    await r.settle();
    expect(r.text('error')).toContain('01REQ');
  });

  const session = async (r: Rendered<unknown>, info: Record<string, unknown>) => {
    const loading = TestBed.inject(AuthService).refresh();
    r.http
      .expectOne('/v1/auth/session')
      .flush({ authenticated: false, setupRequired: false, ...info });
    await loading;
    await r.settle();
  };

  it('offers the identity provider, carrying where the person was headed', async () => {
    const r = await open({ returnUrl: '/previews/01ABC' });
    await session(r, { oidc: { label: 'Sign in with Example' }, passwords: true });
    const sso = r.byTestId('sso') as HTMLAnchorElement;
    expect(sso.textContent?.trim()).toBe('Sign in with Example');
    expect(sso.getAttribute('href')).toBe('/v1/auth/oidc/start?next=%2Fpreviews%2F01ABC');
    expect(r.byTestId('password')).not.toBeNull();
  });

  it('with passwords off there is only the provider, and a failed sign-in says why', async () => {
    const r = await open({ sso: 'no-account' });
    await session(r, { oidc: { label: 'Sign in with Example' }, passwords: false });
    expect(r.byTestId('sso')).not.toBeNull();
    expect(r.el.querySelector('form')).toBeNull();
    expect(r.byTestId('sso-error')?.textContent).toContain('no account here');
  });

  const EXAMPLE = { oidc: { label: 'Sign in with Example' } };

  it('where people may sign up, it welcomes them and offers an account first', async () => {
    const r = await open({ returnUrl: '/previews/01ABC' });
    await session(r, { ...EXAMPLE, passwords: true, signup: true });
    expect(r.el.querySelector('h1')?.textContent).toBe('Welcome to gangway');
    expect(r.el.textContent).toContain('Sign in, or create an account. It takes a minute.');
    const create = r.byTestId('create') as HTMLAnchorElement;
    const sso = r.byTestId('sso') as HTMLAnchorElement;
    expect(create.textContent?.trim()).toBe('Create account');
    expect(create.getAttribute('href')).toBe(
      '/v1/auth/oidc/start?next=%2Fpreviews%2F01ABC&prompt=create',
    );
    expect(sso.textContent?.trim()).toBe('Sign in');
    expect(sso.getAttribute('href')).toBe('/v1/auth/oidc/start?next=%2Fpreviews%2F01ABC');
    expect(create.compareDocumentPosition(sso) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(create.className).toContain('bg-primary');
    expect(sso.className).toContain('border-ink');
  });

  it('where people may sign up, a refused sign-in does not point at an admin', async () => {
    const r = await open({ sso: 'no-account' });
    await session(r, { ...EXAMPLE, passwords: true, signup: true });
    const said = r.byTestId('sso-error')?.textContent ?? '';
    expect(said).toContain('An account could not be made');
    expect(said).not.toContain('admin');
  });

  it('where people may sign up, the password form waits behind a closed disclosure', async () => {
    const r = await open();
    await session(r, { ...EXAMPLE, passwords: true, signup: true });
    const details = r.byTestId('password-disclosure') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.querySelector('summary')?.textContent?.trim()).toBe('Sign in with a password');
    expect(r.el.querySelectorAll('form').length).toBe(1);
    expect(details.querySelector('form')).not.toBeNull();
    expect(r.el.textContent).not.toContain('or with a password');
    type(r, 'email', 'ada@example.com');
    type(r, 'password', 'a long enough passphrase');
    await submit(r);
    r.http.expectOne('/v1/auth/login').flush({ user: USER, permissions: [] });
    await r.settle();
  });

  it('/login?password=1 opens the password form where people may sign up', async () => {
    const r = await open({ password: '1' });
    await session(r, { ...EXAMPLE, passwords: true, signup: true });
    expect((r.byTestId('password-disclosure') as HTMLDetailsElement).open).toBe(true);
    expect(r.byTestId('signed-out')).toBeNull();
  });

  it('after signing out it says so and still offers both ways back in', async () => {
    const went: string[] = [];
    const r = await render(Login, {
      routes: ROUTES,
      providers: [
        routeWith({ 'signed-out': '1' }),
        { provide: HARD_NAVIGATE, useValue: (u: string) => went.push(u) },
      ],
    });
    await session(r, { ...EXAMPLE, passwords: true, signup: true });
    expect(r.text('signed-out')).toBe('You are signed out.');
    expect(r.byTestId('create')).not.toBeNull();
    expect(r.byTestId('sso')?.getAttribute('href')).toBe('/v1/auth/oidc/start?next=%2F');
    expect(went).toEqual([]);
  });

  it('with sign-up off, signing out adds no line to the page', async () => {
    const r = await open({ 'signed-out': '1' });
    await session(r, { ...EXAMPLE, passwords: true });
    expect(r.byTestId('signed-out')).toBeNull();
    expect(r.el.querySelector('h1')?.textContent).toBe('Log in');
  });

  it('where people may sign up and passwords are off, there is no disclosure', async () => {
    const r = await open();
    await session(r, { ...EXAMPLE, passwords: false, signup: true });
    expect(r.byTestId('create')).not.toBeNull();
    expect(r.byTestId('sso')).not.toBeNull();
    expect(r.byTestId('password-disclosure')).toBeNull();
    expect(r.el.querySelector('form')).toBeNull();
  });

  it('with sign-up off the page is the one it always was', async () => {
    for (const signup of [false, undefined]) {
      const r = await open();
      await session(r, { ...EXAMPLE, passwords: true, signup });
      expect(r.el.querySelector('h1')?.textContent).toBe('Log in');
      expect(r.el.textContent).toContain('Use the account your gangway admin gave you.');
      expect(r.byTestId('create')).toBeNull();
      expect(r.byTestId('sso')?.textContent?.trim()).toBe('Sign in with Example');
      expect(r.byTestId('sso')?.className).toContain('border-ink');
      expect(r.el.textContent).toContain('or with a password');
      expect(r.el.querySelector('details')).toBeNull();
      expect(r.el.querySelector('form')).not.toBeNull();
      TestBed.resetTestingModule();
    }
  });

  it('a sign-up flag without a provider changes nothing', async () => {
    const r = await open();
    await session(r, { oidc: null, passwords: true, signup: true });
    expect(r.el.querySelector('h1')?.textContent).toBe('Log in');
    expect(r.byTestId('create')).toBeNull();
    expect(r.el.querySelector('details')).toBeNull();
    expect(r.byTestId('password')).not.toBeNull();
  });

  it('password managers can find the fields', async () => {
    const r = await open();
    expect(r.byTestId('email')!.getAttribute('autocomplete')).toBe('username');
    expect(r.byTestId('password')!.getAttribute('autocomplete')).toBe('current-password');
  });
});

describe('Setup', () => {
  const open = (query: Record<string, string> = { token: 'gw_setup_abc' }) =>
    render(Setup, { routes: ROUTES, providers: [routeWith(query)] });
  const fill = (r: Rendered<unknown>, pw = 'a long enough passphrase', again = pw) => {
    type(r, 'email', 'ada@example.com');
    type(r, 'password', pw);
    type(r, 'confirm', again);
  };

  it('without the link there is no form, only where to find it', async () => {
    const r = await open({});
    expect(r.el.querySelector('form')).toBeNull();
    expect(r.text('no-token')).toContain('docker logs gangway');
  });

  it('posts the token from the URL with the new account, then goes in', async () => {
    const r = await open();
    fill(r);
    await r.settle();
    await submit(r);
    const req = r.http.expectOne('/v1/auth/setup');
    expect(req.request.body).toEqual({
      token: 'gw_setup_abc',
      email: 'ada@example.com',
      password: 'a long enough passphrase',
    });
    req.flush(
      { user: USER, permissions: ['users.manage'] },
      { status: 201, statusText: 'Created' },
    );
    await r.settle();
    await r.settle();
    expect(TestBed.inject(Router).url).toBe('/');
  });

  it('the button stays off until the password is long enough and typed twice', async () => {
    const r = await open();
    const button = () => r.byTestId('submit') as HTMLButtonElement;
    fill(r, 'short', 'short');
    await r.settle();
    expect(button().disabled).toBe(true);
    fill(r, 'a long enough passphrase', 'a long enough passphrasE');
    await r.settle();
    expect(button().disabled).toBe(true);
    expect(r.text('mismatch')).toBe('These do not match yet.');
    fill(r);
    await r.settle();
    expect(button().disabled).toBe(false);
    expect(r.byTestId('mismatch')).toBeNull();
  });

  it('a dead setup link explains that every restart prints a new one', async () => {
    const r = await open();
    fill(r);
    await r.settle();
    await submit(r);
    r.http
      .expectOne('/v1/auth/setup')
      .flush({ title: 'forbidden' }, { status: 403, statusText: 'x' });
    await r.settle();
    expect(r.text('error')).toContain('not valid');
    expect(r.text('error')).toContain('every time gangway starts');
  });

  it('says when setup is already done, and shows server-side validation failures', async () => {
    const r = await open();
    fill(r);
    await r.settle();
    await submit(r);
    r.http
      .expectOne('/v1/auth/setup')
      .flush({ title: 'not found' }, { status: 404, statusText: 'x' });
    await r.settle();
    expect(r.text('error')).toContain('already been completed');

    await submit(r);
    r.http
      .expectOne('/v1/auth/setup')
      .flush(
        { title: 'unprocessable', issues: [{ path: 'email', message: 'Invalid email' }] },
        { status: 422, statusText: 'x' },
      );
    await r.settle();
    expect(r.text('error')).toBe('email: Invalid email');
  });

  it('password managers are told these are new passwords', async () => {
    const r = await open();
    expect(r.byTestId('password')!.getAttribute('autocomplete')).toBe('new-password');
    expect(r.byTestId('confirm')!.getAttribute('autocomplete')).toBe('new-password');
  });
});
