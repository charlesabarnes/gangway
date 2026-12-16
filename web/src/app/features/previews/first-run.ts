import { Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AuthService } from '../../core/auth.service';
import { AgentPrompt } from '../../ui/agent-prompt';
import { Btn } from '../../ui/button';

@Component({
  selector: 'app-first-run',
  imports: [AgentPrompt, Btn, RouterLink],
  host: { class: 'block' },
  template: `
    <div class="gw-neatline flex flex-col gap-6 px-6 py-10" data-testid="first-run">
      <div class="flex flex-col gap-1.5">
        <h2 class="gw-h2">Make your first preview</h2>
        <p class="max-w-prose text-sm text-muted">
          A preview is a page, a deck or an app on its own URL. It appears here as soon as it is
          made.
        </p>
      </div>
      @if (canConnect() || canDeploy()) {
        <div class="grid gap-6 sm:grid-cols-2">
          @if (canConnect()) {
            <div class="flex flex-col items-start gap-2.5" data-testid="first-run-connect">
              <a appBtn routerLink="/account" fragment="connect-agent" data-testid="first-connect"
                >Connect Claude</a
              >
              <p class="text-sm text-muted">Your AI can then publish pages, decks and apps here.</p>
            </div>
          }
          @if (canDeploy()) {
            <div class="flex flex-col items-start gap-2.5" data-testid="first-run-make">
              <a
                appBtn
                [variant]="canConnect() ? 'ghost' : 'primary'"
                routerLink="/new"
                data-testid="empty-new"
                >Make something</a
              >
              <p class="text-sm text-muted">Start from a starter or drop in your own files.</p>
            </div>
          }
        </div>
      }
      @if (canConnect() && canDeploy()) {
        <app-agent-prompt
          class="max-w-xl"
          prompt="Make a one-page site on gangway about [what you want]. Deploy it and give me the link."
        />
      }
      <details class="text-sm" data-testid="api-hint">
        <summary class="gw-action inline-block">Use the API instead</summary>
        <p class="mt-3 text-muted">
          Deploy one with an API token. It appears here with no refresh.
        </p>
        <pre
          class="mt-3 overflow-x-auto bg-log p-3 text-left font-mono text-xs text-log-fg"
          data-testid="curl"
          >{{ curl }}</pre>
      </details>
    </div>
  `,
})
export class FirstRun {
  readonly #auth = inject(AuthService);

  protected readonly curl = [
    `curl -X POST ${typeof location === 'undefined' ? '' : location.origin}/v1/previews \\`,
    `  -H "Authorization: Bearer $GANGWAY_TOKEN" -H 'content-type: application/json' \\`,
    `  -d '{"name":"hello","source":{"kind":"image","image":"traefik/whoami:v1.10","port":80}}'`,
  ].join('\n');

  protected readonly canConnect = computed(() => this.#auth.can('tokens.manage_own'));
  protected readonly canDeploy = computed(
    () => this.#auth.can('previews.deploy') || this.#auth.can('previews.deploy_static'),
  );
}
