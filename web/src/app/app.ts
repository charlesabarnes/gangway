import { Component, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { filter, map } from 'rxjs';
import { AuthService } from './core/auth.service';
import { adminTabs } from './features/admin/tabs';
import { HealthService } from './health';
import { ThemeService } from './core/theme';
import { Mark } from './ui/mark';
import { ThemeToggle } from './ui/theme-toggle';
import { Toasts } from './ui/toast';
import { UserMenu } from './ui/user-menu';

@Component({
  imports: [Mark, RouterLink, RouterLinkActive, RouterOutlet, ThemeToggle, Toasts, UserMenu],
  selector: 'app-root',
  templateUrl: './app.html',
})
export class App {
  protected readonly auth = inject(AuthService);
  readonly #router = inject(Router);

  protected readonly health = toSignal(inject(HealthService).check());
  readonly #url = toSignal(
    this.#router.events.pipe(
      filter((e) => e instanceof NavigationEnd),
      map((e) => e.urlAfterRedirects),
    ),
    { initialValue: this.#router.url },
  );

  constructor() {
    // Created at boot so it follows the system theme on every page, header or not.
    inject(ThemeService);
  }

  protected readonly admin = computed(() => adminTabs((p) => this.auth.can(p)).length > 0);

  protected readonly chrome = computed(
    () => this.auth.authenticated() && !/^\/(login|setup)(\?|\/|$)/.test(this.#url()),
  );

  protected async logout(): Promise<void> {
    await this.auth.logout().catch(() => {});
    await this.#router.navigateByUrl('/login?signed-out=1');
  }
}
