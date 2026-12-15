import { Component, input } from '@angular/core';
import { RouterLink } from '@angular/router';

/** Stands where a control would be when the org's plan does not include it. */
@Component({
  selector: 'app-upgrade-nudge',
  imports: [RouterLink],
  host: { class: 'block' },
  template: `
    <div
      class="flex flex-wrap items-center gap-x-4 gap-y-2 border border-rule bg-surface px-4 py-3 text-sm"
      data-testid="upgrade-nudge"
    >
      <span class="gw-tag">Paid plan</span>
      <span class="min-w-48 flex-1">{{ what() }}</span>
      <a
        routerLink="/org"
        class="font-medium underline decoration-flag decoration-2 underline-offset-4 hover:decoration-ink"
        data-testid="upgrade-link"
        >See plans</a
      >
    </div>
  `,
})
export class UpgradeNudge {
  readonly what = input.required<string>();
}
