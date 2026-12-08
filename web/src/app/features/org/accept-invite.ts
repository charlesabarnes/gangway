import { HttpClient } from '@angular/common/http';
import { Component, computed, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { HARD_NAVIGATE } from '../../core/auth.guard';
import { AuthService } from '../../core/auth.service';
import type { OrgJoined } from '../../core/org.types';
import { toProblem } from '../../core/problem';
import { Btn } from '../../ui/button';
import { ErrorAlert } from '../../ui/error-alert';
import { Skeleton } from '../../ui/skeleton';
import { AuthCard } from '../auth/auth-card';

const KEPT = 'gw-invite';

/** Where an org's invitation link lands: sign in if needed, then join that org. */
@Component({
  selector: 'app-accept-invite',
  imports: [AuthCard, Btn, ErrorAlert, RouterLink, Skeleton],
  template: `
    <app-auth-card [heading]="joined() ? 'You are in' : 'Invitation'">
      <span lede>
        @if (joined(); as j) {
          You joined <span class="font-semibold" data-testid="joined-org">{{ j.org.name }}</span> as
          {{ j.role.name }}.
        }
      </span>

      @if (joined(); as j) {
        <div class="flex flex-col gap-4">
          @if (error(); as e) {
            <app-error-alert class="px-3 py-2.5" data-testid="error">{{ e }}</app-error-alert>
          }
          <button
            appBtn
            type="button"
            class="w-full"
            [disabled]="busy()"
            (click)="go(j)"
            data-testid="switch"
          >
            Go to {{ j.org.name }}
          </button>
          <a routerLink="/" class="gw-action inline-block" data-testid="stay">Stay where I am</a>
        </div>
      } @else if (gone()) {
        <div class="space-y-[18px]">
          <app-error-alert class="px-3 py-2.5" data-testid="gone">
            <p class="font-medium">This invitation cannot be used.</p>
            <p class="mt-1">
              @if (email(); as e) {
                You are signed in as <span class="font-mono">{{ e }}</span>. An invitation works
                once, for 7 days, and only for the address it was sent to.
              }
              Ask whoever invited you for a new one.
            </p>
          </app-error-alert>
          <a routerLink="/" class="gw-action inline-block">Go to gangway</a>
        </div>
      } @else if (error(); as e) {
        <app-error-alert class="px-3 py-2.5" data-testid="error">{{ e }}</app-error-alert>
      } @else {
        <app-skeleton [count]="2" label="Checking the invitation" />
      }
    </app-auth-card>
  `,
})
export class AcceptInvite {
  readonly #http = inject(HttpClient);
  readonly #auth = inject(AuthService);
  readonly #router = inject(Router);
  readonly #navigate = inject(HARD_NAVIGATE);

  protected readonly joined = signal<OrgJoined | null>(null);
  protected readonly gone = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly email = computed(() => this.#auth.user()?.email ?? null);

  constructor() {
    // The secret rides in the fragment, off server logs. It leaves the address bar at once and
    // waits in this tab's own storage while its person signs in.
    const token = location.hash.replace(/^#/, '');
    if (token !== '') {
      sessionStorage.setItem(KEPT, token);
      history.replaceState(history.state, '', location.pathname);
    }
    void this.#open(); // NOSONAR the load starts with the component; moving it to ngOnInit changes its timing
  }

  async #open(): Promise<void> {
    await this.#auth.ensureLoaded();
    if (!this.#auth.authenticated()) {
      await this.#router.navigate(['/login'], { queryParams: { returnUrl: '/invite' } });
      return;
    }
    const token = sessionStorage.getItem(KEPT) ?? '';
    if (token === '') {
      this.gone.set(true);
      return;
    }
    try {
      this.joined.set(
        await firstValueFrom(this.#http.post<OrgJoined>('/v1/org/invites/accept', { token })),
      );
      this.#forget(token);
    } catch (err) {
      const p = toProblem(err);
      // Only a refusal of the link ends it; no answer, or one about the session, is retried.
      const refused = p.status >= 400 && p.status < 500 && p.status !== 401 && p.status !== 429;
      if (refused) this.#forget(token);
      if (p.status === 404) this.gone.set(true);
      else this.error.set(p.detail);
    }
  }

  #forget(token: string): void {
    if (sessionStorage.getItem(KEPT) === token) sessionStorage.removeItem(KEPT);
  }

  protected async go(j: OrgJoined): Promise<void> {
    this.busy.set(true);
    this.error.set(null);
    try {
      await firstValueFrom(this.#http.put('/v1/session/org', { orgId: j.org.id }));
      // A full load, so no list, cache or event stream from the last org carries over.
      this.#navigate('/previews');
    } catch (err) {
      this.busy.set(false);
      this.error.set(toProblem(err).detail);
    }
  }
}
