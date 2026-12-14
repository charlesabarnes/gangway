import { InjectionToken, inject } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';
import { AuthService } from './auth.service';

// returnUrl is attacker-controlled, so only a same-origin path is followed.
export function safeReturnUrl(raw: string | null | undefined): string {
  if (
    !raw ||
    !raw.startsWith('/') ||
    raw.startsWith('//') ||
    raw.startsWith('/\\') ||
    raw.startsWith('/login') ||
    raw.startsWith('/setup') ||
    raw.startsWith('/forgot-password') ||
    raw.startsWith('/set-password')
  )
    return '/';
  return raw;
}

export const isServerReturn = (url: string): boolean => url.startsWith('/v1/auth/gate?');

export const HARD_NAVIGATE = new InjectionToken<(url: string) => void>('HARD_NAVIGATE', {
  providedIn: 'root',
  factory: () => (url: string) => location.assign(url),
});

export function providerUrl(returnUrl: string | null | undefined, create = false): string {
  const start = `/v1/auth/oidc/start?next=${encodeURIComponent(safeReturnUrl(returnUrl))}`;
  return create ? `${start}&prompt=create` : start;
}

const STAY = ['sso', 'signed-out', 'password'];
const SENT_AT = 'gw-sso-sent';
const SENT_WINDOW_MS = 10_000;

function justSent(): boolean {
  try {
    const at = Number(sessionStorage.getItem(SENT_AT));
    if (Date.now() - at < SENT_WINDOW_MS) return true;
    sessionStorage.setItem(SENT_AT, String(Date.now()));
  } catch {
    return false;
  }
  return false;
}

function reloadWhenRestored(): void {
  addEventListener('pageshow', (e) => {
    if (e.persisted) location.reload();
  });
}

export const authGuard: CanActivateFn = async (_route, state) => {
  const auth = inject(AuthService);
  const router = inject(Router);
  await auth.ensureLoaded();
  if (auth.authenticated()) return true;
  if (auth.setupRequired() && !auth.signup()) return router.createUrlTree(['/setup']);
  return router.createUrlTree(['/login'], {
    queryParams: state.url === '/' ? {} : { returnUrl: state.url },
  });
};

export const anonymousOnly: CanActivateFn = async (route) => {
  const auth = inject(AuthService);
  const router = inject(Router);
  const hardNavigate = inject(HARD_NAVIGATE);
  const query = route.queryParamMap;
  await auth.ensureLoaded();
  if (auth.authenticated()) {
    const to = safeReturnUrl(query.get('returnUrl'));
    if (isServerReturn(to)) {
      hardNavigate(to);
      return false;
    }
    return router.parseUrl(to);
  }
  if (auth.signup()) {
    if (STAY.some((flag) => query.has(flag)) || justSent()) return true;
    reloadWhenRestored();
    hardNavigate(providerUrl(query.get('returnUrl'), query.has('create')));
    return false;
  }
  if (auth.setupRequired())
    return router.createUrlTree(['/setup'], { queryParams: route.queryParams });
  return true;
};

export const setupOnly: CanActivateFn = async () => {
  const auth = inject(AuthService);
  const router = inject(Router);
  await auth.ensureLoaded();
  if (auth.setupRequired()) return true;
  return router.createUrlTree([auth.authenticated() ? '/' : '/login']);
};
