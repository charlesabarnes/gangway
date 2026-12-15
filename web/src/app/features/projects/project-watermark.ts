import { Component, computed, inject, input, output } from '@angular/core';
import { AuthService } from '../../core/auth.service';
import { FIELD } from '../../ui/field';
import { UpgradeNudge } from '../../ui/upgrade-nudge';

type Choice = 'on' | 'off' | '';

const WATERMARKS: { value: Choice; label: string }[] = [
  { value: '', label: 'the server’s' },
  { value: 'on', label: 'shown' },
  { value: 'off', label: 'hidden' },
];

/** A repository's own choice of watermark, or the way to a plan that offers one. */
@Component({
  selector: 'app-project-watermark',
  imports: [UpgradeNudge],
  host: { class: 'flex flex-col gap-1' },
  template: `
    @if (kept()) {
      <span class="gw-label">gangway watermark</span>
      <app-upgrade-nudge what="It stays on every preview on this plan. A paid plan takes it off." />
    } @else {
      <label class="flex flex-col gap-1"
        ><span class="gw-label">gangway watermark</span
        ><select
          [class]="field"
          [disabled]="!allowed()"
          (change)="changed.emit($any($event.target).value || null)"
          data-testid="watermark"
        >
          @for (w of watermarks; track w.value) {
            <option [value]="w.value" [selected]="w.value === (value() ?? '')">
              {{ w.label }}
            </option>
          }
        </select></label
      >
    }
  `,
})
export class ProjectWatermark {
  readonly value = input.required<'on' | 'off' | null | undefined>();
  readonly changed = output<'on' | 'off' | null>();

  readonly #auth = inject(AuthService);

  protected readonly field = FIELD;
  protected readonly watermarks = WATERMARKS;
  protected readonly allowed = computed(() => this.#auth.can('previews.watermark'));
  protected readonly kept = computed(() => this.#auth.planLacks('removeWatermark'));
}
