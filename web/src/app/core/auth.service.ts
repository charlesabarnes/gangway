import { HttpClient } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import type { LoginResponse, Permission, SessionInfo, SessionUser } from './api.types';
import type { PlanFeature } from './session.types';

@Injectable({ providedIn: 'root' })
export class AuthService {
  readonly #http = inject(HttpClient);

  readonly #info = signal<SessionInfo | null>(null);
  #loading: Promise<void> | null = null;

  readonly loaded = computed(() => this.#info() !== null);
  readonly authenticated = computed(() => this.#info()?.authenticated === true);
  readonly setupRequired = computed(() => this.#info()?.setupRequired === true);
  /** The server can email a reset link, so the login page offers one. */
  readonly passwordReset = computed(() => {
    const i = this.#info();
    return i?.authenticated === false && i.passwordReset === true;
  });
  readonly oidc = computed(() => {
    const i = this.#info();
    return i?.authenticated === false ? (i.oidc?.label ?? null) : null;
  });
  readonly signup = computed(() => {
    const i = this.#info();
    return i?.authenticated === false && i.signup === true && i.oidc != null;
  });
  readonly accountUrl = computed(() => {
    const i = this.#info();
    return i?.authenticated === true ? (i.accountUrl ?? null) : null;
  });
  readonly #heldBack = computed(() => {
    const i = this.#info();
    return i?.authenticated === true ? (i.heldBack ?? []) : [];
  });
  readonly passwords = computed(() => {
    const i = this.#info();
    return i?.passwords !== false;
  });
  readonly user = computed<SessionUser | null>(() => {
    const i = this.#info();
    return i?.authenticated ? (i.user ?? null) : null;
  });
  readonly permissions = computed<ReadonlySet<Permission>>(() => {
    const i = this.#info();
    return new Set(i?.authenticated ? i.permissions : []);
  });
  readonly unreachable = signal(false);

  planLacks(feature: PlanFeature): boolean {
    return this.#heldBack().includes(feature);
  }

  can(permission: Permission): boolean {
    return this.permissions().has(permission);
  }

  /** The settings an org keeps for itself: whoever holds the server's settings, or the org's own. */
  canReadOrgSettings(): boolean {
    return this.can('settings.read') || this.can('settings.org_read');
  }

  canWriteOrgSettings(): boolean {
    return this.can('settings.write') || this.can('settings.org_write');
  }

  ensureLoaded(): Promise<void> {
    if (this.loaded()) return Promise.resolve();
    this.#loading ??= this.refresh().finally(() => {
      this.#loading = null;
    });
    return this.#loading;
  }

  async refresh(): Promise<void> {
    try {
      const early = this.#prefetched();
      this.#set(
        (early && (await early.catch(() => null))) ??
          (await firstValueFrom(this.#http.get<SessionInfo>('/v1/auth/session'))),
      );
      this.unreachable.set(false);
    } catch {
      this.#set({ authenticated: false, setupRequired: false });
      this.unreachable.set(true);
    }
  }

  /** The session index.html asked for before the app loaded; used once. */
  #prefetched(): Promise<SessionInfo> | undefined {
    const w = window as { gwSession?: Promise<SessionInfo> };
    const early = w.gwSession;
    delete w.gwSession;
    return early;
  }

  #set(info: SessionInfo): void {
    this.#info.set(info);
    try {
      if (info.authenticated) localStorage.setItem('gw-signed-in', '1');
      else localStorage.removeItem('gw-signed-in');
    } catch {
      // Storage may be off; the header then just waits for the app.
    }
  }

  async login(email: string, password: string): Promise<void> {
    this.#signedIn(
      await firstValueFrom(this.#http.post<LoginResponse>('/v1/auth/login', { email, password })),
    );
  }

  async setup(token: string, email: string, password: string): Promise<void> {
    this.#signedIn(
      await firstValueFrom(
        this.#http.post<LoginResponse>('/v1/auth/setup', { token, email, password }),
      ),
    );
  }

  /** Uses an emailed invitation or reset link, and is then logged in. */
  async redeemLink(token: string, password: string): Promise<void> {
    this.#signedIn(
      await firstValueFrom(
        this.#http.post<LoginResponse>('/v1/auth/link/redeem', { token, password }),
      ),
    );
  }

  async logout(): Promise<void> {
    try {
      await firstValueFrom(this.#http.post('/v1/auth/logout', null));
    } finally {
      this.clear();
      // The anonymous session says whether the login page may offer a password reset.
      void this.refresh();
    }
  }

  clear(): void {
    this.#set({ authenticated: false, setupRequired: false });
  }

  expire(): void {
    this.clear();
    this.#info.set(null);
  }

  #signedIn(r: LoginResponse): void {
    this.#set({
      authenticated: true,
      setupRequired: false,
      user: r.user,
      permissions: r.permissions,
    });
    this.unreachable.set(false);
  }
}
