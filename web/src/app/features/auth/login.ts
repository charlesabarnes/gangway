import { NgTemplateOutlet } from '@angular/common';
import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { HARD_NAVIGATE, isServerReturn, providerUrl, safeReturnUrl } from '../../core/auth.guard';
import { AuthService } from '../../core/auth.service';
import { toProblem } from '../../core/problem';
import { Btn } from '../../ui/button';
import { ErrorAlert } from '../../ui/error-alert';
import { AuthCard, FIELD, LABEL } from './auth-card';

const NO_SIGNUP = 'An account could not be made for that sign-in. Try again later.';
const SSO_ERRORS: Record<string, string> = {
  'no-account': 'There is no account here for that sign-in. Ask your gangway admin to add you.',
  failed: 'Signing in with the identity provider did not work. Try again.',
  cancelled: 'Sign-in was cancelled.',
  'rate-limited': 'Too many failed sign-ins. Wait a moment and try again.',
  unavailable: 'The identity provider is not answering. Try again in a moment.',
};

@Component({
  selector: 'app-login',
  imports: [AuthCard, Btn, ErrorAlert, NgTemplateOutlet, RouterLink],
  template: `
    <app-auth-card [heading]="auth.signup() ? 'Welcome to gangway' : 'Log in'">
      <span lede>{{
        auth.signup()
          ? 'Sign in, or create an account. It takes a minute.'
          : 'Use the account your gangway admin gave you.'
      }}</span>

      @if (auth.unreachable()) {
        <app-error-alert class="mb-[18px] block px-3 py-2.5" data-testid="unreachable">
          Cannot reach the server. It may be restarting — try again in a moment.
        </app-error-alert>
      }
      @if (ssoError(); as e) {
        <app-error-alert class="mb-[18px] block px-3 py-2.5" data-testid="sso-error">{{
          e
        }}</app-error-alert>
      }
      @if (auth.signup()) {
        @if (signedOut) {
          <p class="mb-[18px] text-center text-xs text-muted" data-testid="signed-out">
            You are signed out.
          </p>
        }
        <a
          appBtn
          class="w-full !py-[13px] !text-sm !tracking-[.14em]"
          [href]="createHref()"
          data-testid="create"
          >Create account</a
        >
        <a
          appBtn
          variant="ghost"
          class="mt-3 w-full !py-[13px] !text-sm !tracking-[.14em]"
          [href]="ssoHref()"
          data-testid="sso"
          >Sign in</a
        >
        @if (auth.passwords()) {
          <details class="mt-[18px]" [open]="passwordAsked" data-testid="password-disclosure">
            <summary class="cursor-pointer text-center text-xs text-muted hover:text-ink">
              Sign in with a password
            </summary>
            <div class="mt-[18px]">
              <ng-container [ngTemplateOutlet]="passwordForm" />
            </div>
          </details>
        }
      } @else {
        @if (auth.oidc(); as label) {
          <a
            appBtn
            [variant]="auth.passwords() ? 'ghost' : 'primary'"
            class="w-full !py-[13px] !text-sm !tracking-[.14em]"
            [href]="ssoHref()"
            data-testid="sso"
            >{{ label }}</a
          >
          @if (auth.passwords()) {
            <p class="my-[18px] text-center text-xs text-muted">or with a password</p>
          }
        }
        @if (auth.passwords()) {
          <ng-container [ngTemplateOutlet]="passwordForm" />
        }
      }

      <ng-template #passwordForm>
        <form (submit)="submit($event)" novalidate class="space-y-[18px]">
          @if (error(); as e) {
            <app-error-alert class="px-3 py-2.5" data-testid="error">{{ e }}</app-error-alert>
          }

          <div>
            <label for="email" [class]="label">Email</label>
            <input
              id="email"
              name="email"
              type="email"
              autocomplete="username"
              required
              autofocus
              [class]="field"
              [value]="email()"
              (input)="email.set($any($event.target).value)"
              data-testid="email"
            />
          </div>
          <div>
            <label for="password" [class]="label">Password</label>
            <input
              id="password"
              name="password"
              type="password"
              autocomplete="current-password"
              required
              [class]="field"
              [value]="password()"
              (input)="password.set($any($event.target).value)"
              data-testid="password"
            />
            @if (auth.passwordReset()) {
              <a
                routerLink="/forgot-password"
                [queryParams]="email().trim() ? { email: email().trim() } : {}"
                class="mt-2 inline-block text-xs text-muted hover:text-ink"
                data-testid="forgot"
                >Forgot your password?</a
              >
            }
          </div>

          <button
            appBtn
            type="submit"
            class="w-full !py-[13px] !text-sm !tracking-[.14em]"
            [disabled]="busy() || lockedFor() > 0"
            data-testid="submit"
          >
            @if (lockedFor() > 0) {
              Try again in {{ countdown() }}
            } @else if (busy()) {
              Logging in…
            } @else {
              Log in
            }
          </button>
        </form>
      </ng-template>
    </app-auth-card>
  `,
})
export class Login {
  protected readonly auth = inject(AuthService);
  readonly #router = inject(Router);
  readonly #route = inject(ActivatedRoute);
  readonly #hardNavigate = inject(HARD_NAVIGATE);

  protected readonly field = FIELD;
  protected readonly label = LABEL;

  protected readonly email = signal('');
  protected readonly password = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);

  // Where the identity provider's callback sent the browser back, and why.
  protected readonly ssoError = computed(() => {
    const reason = this.#route.snapshot.queryParamMap.get('sso');
    if (reason === 'no-account' && this.auth.signup()) return NO_SIGNUP;
    return reason === null ? null : (SSO_ERRORS[reason] ?? SSO_ERRORS['failed']!);
  });
  readonly #returnUrl = this.#route.snapshot.queryParamMap.get('returnUrl');
  protected readonly ssoHref = computed(() => providerUrl(this.#returnUrl));
  protected readonly createHref = computed(() => providerUrl(this.#returnUrl, true));
  protected readonly signedOut = this.#route.snapshot.queryParamMap.has('signed-out');
  protected readonly passwordAsked = this.#route.snapshot.queryParamMap.has('password');

  protected readonly lockedFor = signal(0);
  protected readonly countdown = computed(() => {
    const s = this.lockedFor();
    return s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`;
  });
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor() {
    inject(DestroyRef).onDestroy(() => this.#stop());
  }

  protected async submit(e: Event): Promise<void> {
    e.preventDefault();
    if (this.busy() || this.lockedFor() > 0) return;
    if (this.email().trim() === '' || this.password() === '') {
      this.error.set('Enter your email and password.');
      return;
    }

    this.busy.set(true);
    this.error.set(null);
    try {
      await this.auth.login(this.email().trim(), this.password());
      const to = safeReturnUrl(this.#route.snapshot.queryParamMap.get('returnUrl'));
      if (isServerReturn(to)) this.#hardNavigate(to);
      else await this.#router.navigateByUrl(to);
    } catch (err) {
      const p = toProblem(err);
      this.password.set('');
      if (p.status === 429) {
        this.error.set('Too many failed attempts. Logging in is paused for a moment.');
        this.#lock(p.retryAfter ?? 60);
      } else if (p.status === 401) {
        this.error.set('Wrong email or password.');
      } else {
        this.error.set(
          p.requestId
            ? `${p.title}: ${p.detail} (request ${p.requestId})`
            : `${p.title}: ${p.detail}`,
        );
      }
    } finally {
      this.busy.set(false);
    }
  }

  #lock(seconds: number): void {
    this.#stop();
    this.lockedFor.set(Math.ceil(seconds));
    this.#timer = setInterval(() => {
      this.lockedFor.update((s) => Math.max(0, s - 1));
      if (this.lockedFor() === 0) {
        this.#stop();
        this.error.set(null);
      }
    }, 1000);
  }

  #stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }
}
