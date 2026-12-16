import { Component, inject, input, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Btn } from './button';
import { ClipboardService } from './clipboard';
import { ToastService } from './toast';

/** A prompt to hand to the person's own agent, which does the work through gangway. */
@Component({
  selector: 'app-agent-prompt',
  imports: [Btn, RouterLink],
  host: { class: 'block' },
  template: `
    <div
      class="flex flex-col gap-2 border border-l-[6px] border-ink border-l-flag bg-surface px-5 py-4"
      data-testid="agent-prompt"
    >
      <div class="flex items-center gap-3">
        <span class="gw-label text-ink">Ask your agent</span>
        <button
          appBtn
          type="button"
          size="sm"
          class="ml-auto"
          (click)="copy()"
          data-testid="agent-prompt-copy"
        >
          {{ copied() ? 'Copied' : 'Copy' }}
        </button>
      </div>
      <p
        class="m-0 font-mono text-[13px] leading-relaxed break-words whitespace-pre-wrap"
        data-testid="agent-prompt-text"
        [textContent]="prompt()"
      ></p>
      <p class="m-0 text-[13px] text-muted">
        Paste it into Claude, Codex or any agent connected to gangway.
        <a
          routerLink="/account"
          fragment="connect-agent"
          class="underline decoration-flag decoration-2 underline-offset-4 hover:decoration-ink"
          >Connect an agent</a
        >
      </p>
    </div>
  `,
})
export class AgentPrompt {
  readonly prompt = input.required<string>();

  readonly #clipboard = inject(ClipboardService);
  readonly #toasts = inject(ToastService);
  protected readonly copied = signal(false);

  protected async copy(): Promise<void> {
    if (!(await this.#clipboard.write(this.prompt()))) {
      this.#toasts.info('Could not copy', 'Select the prompt and copy it by hand.');
      return;
    }
    this.copied.set(true);
    setTimeout(() => this.copied.set(false), 2000);
  }
}
