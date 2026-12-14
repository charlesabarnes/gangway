import { Location } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import {
  Component,
  DestroyRef,
  InjectionToken,
  computed,
  inject,
  output,
  signal,
} from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { HARD_NAVIGATE } from '../../core/auth.guard';
import type { OrgBillingOverview } from '../../core/org.types';
import { toProblem } from '../../core/problem';
import { QueryCache } from '../../core/query';
import { Btn } from '../../ui/button';
import { ErrorAlert } from '../../ui/error-alert';
import { Skeleton } from '../../ui/skeleton';

const BILLING_RECHECKS = 12;

export const BILLING_RECHECK_MS = new InjectionToken<number>('BILLING_RECHECK_MS', {
  providedIn: 'root',
  factory: () => 5_000,
});

@Component({
  selector: 'app-org-billing',
  imports: [Btn, ErrorAlert, Skeleton],
  host: { class: 'gw-neatline flex flex-col gap-5 p-6', 'data-testid': 'billing' },
  template: `
    <div class="flex flex-wrap items-baseline gap-3">
      <h2 class="gw-h2">Plan</h2>
      @if (plan.data(); as b) {
        <span class="gw-tag" data-testid="billing-plan">{{ b.plan.name }}</span>
        @if (b.status === 'past_due') {
          <span class="gw-tag border-danger text-danger" data-testid="billing-past-due"
            >Past due</span
          >
        }
      }
    </div>
    @if (returned()) {
      <p
        class="bg-flag/20 p-4 text-[15px] font-medium shadow-[inset_3px_0_0_var(--gw-flag)]"
        role="status"
        data-testid="billing-thanks"
      >
        Thank you. The new plan is on within a minute.
      </p>
    }
    @if (plan.error(); as e) {
      <app-error-alert [problem]="e" data-testid="billing-load-error" />
    } @else if (plan.data(); as b) {
      @if (b.seats !== null || b.usage.length > 0) {
        <dl class="grid gap-x-10 gap-y-2 sm:grid-cols-2">
          @if (b.seats !== null) {
            <div class="gw-fact">
              <dt>Seats</dt>
              <dd data-testid="billing-seats">{{ b.seats }}</dd>
            </div>
          }
          @for (line of b.usage; track $index) {
            <div class="text-sm" data-testid="billing-usage">{{ line }}</div>
          }
        </dl>
      }
      @if (b.plan.paid) {
        @if (included().length > 0) {
          <ul class="flex flex-col gap-1 text-sm" data-testid="billing-includes">
            @for (line of included(); track $index) {
              <li>{{ line }}</li>
            }
          </ul>
        }
        <div>
          <button
            appBtn
            variant="ghost"
            type="button"
            [disabled]="going()"
            (click)="go()"
            data-testid="billing-manage"
          >
            Change or cancel the plan
          </button>
        </div>
      } @else {
        <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          @for (p of b.plans; track p.id) {
            <button
              type="button"
              class="flex flex-col gap-2 p-5 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-flag disabled:cursor-default"
              [class.gw-neatline]="p.id !== choice()?.id"
              [class.gw-neatline-strong]="p.id === choice()?.id"
              [attr.aria-pressed]="p.id === choice()?.id"
              [disabled]="p.current"
              (click)="picked.set(p.id)"
              data-testid="billing-tile"
            >
              <span class="flex flex-wrap items-baseline gap-2">
                <span class="text-[15px] font-medium">{{ p.name }}</span>
                @if (p.current) {
                  <span class="gw-tag">Current</span>
                }
              </span>
              <span class="font-mono text-[13px]">{{ p.price }}</span>
              <span class="flex flex-col gap-1 text-[13px] text-muted">
                @for (line of p.includes; track $index) {
                  <span>{{ line }}</span>
                }
              </span>
            </button>
          }
        </div>
        @if (choice(); as c) {
          <div>
            <button
              appBtn
              type="button"
              [disabled]="going()"
              (click)="go(c.id)"
              data-testid="billing-pay"
            >
              Continue to payment
            </button>
          </div>
        }
      }
      @if (error(); as e) {
        <p class="text-sm text-danger" role="alert" data-testid="billing-error">{{ e }}</p>
      }
    } @else {
      <app-skeleton kind="rows" [count]="2" />
    }
  `,
})
export class OrgBilling {
  readonly changed = output<void>();

  readonly #http = inject(HttpClient);
  readonly #queries = inject(QueryCache);
  readonly #navigate = inject(HARD_NAVIGATE);
  readonly #route = inject(ActivatedRoute);

  protected readonly plan = this.#queries.query('org/billing', () =>
    firstValueFrom(this.#http.get<OrgBillingOverview>('/v1/org/billing')),
  );
  protected readonly returned = signal(
    this.#route.snapshot.queryParamMap.get('billing') === 'done',
  );
  protected readonly picked = signal<string | null>(null);
  protected readonly choice = computed(() => {
    const open = (this.plan.data()?.plans ?? []).filter((p) => !p.current);
    return open.find((p) => p.id === this.picked()) ?? open[0] ?? null;
  });
  protected readonly included = computed(
    () => this.plan.data()?.plans.find((p) => p.current)?.includes ?? [],
  );
  protected readonly going = signal(false);
  protected readonly error = signal<string | null>(null);

  #gone = false;

  constructor() {
    const destroyed = inject(DestroyRef);
    destroyed.onDestroy(() => (this.#gone = true));
    if (!this.returned()) return;
    inject(Location).replaceState('/org');
    void this.#recheck(inject(BILLING_RECHECK_MS));
  }

  async #recheck(delay: number): Promise<void> {
    await this.plan.refresh();
    for (let left = BILLING_RECHECKS; left > 0; left--) {
      await new Promise((r) => setTimeout(r, delay));
      if (this.#gone || this.plan.data()?.plan.paid) return;
      this.changed.emit();
      await this.plan.refresh();
    }
  }

  protected async go(plan?: string): Promise<void> {
    if (this.going()) return;
    this.going.set(true);
    this.error.set(null);
    try {
      const body = plan === undefined ? {} : { plan };
      const { url } = await firstValueFrom(
        this.#http.post<{ url: string }>('/v1/org/billing/plan', body),
      );
      if (!this.#gone) this.#navigate(url);
    } catch (e) {
      this.error.set(toProblem(e).detail);
      this.going.set(false);
    }
  }
}
