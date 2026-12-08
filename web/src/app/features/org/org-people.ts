import { DatePipe } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import {
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { AuthService } from '../../core/auth.service';
import type {
  OrgInvite,
  OrgInviteCreated,
  OrgInviteList,
  OrgMember,
  OrgRoleName,
} from '../../core/org.types';
import { issuesOrDetail, toProblem } from '../../core/problem';
import { QueryCache } from '../../core/query';
import { Btn } from '../../ui/button';
import { ClipboardService } from '../../ui/clipboard';
import { ConfirmDialog } from '../../ui/confirm-dialog';
import { ErrorAlert } from '../../ui/error-alert';
import { FIELD } from '../../ui/field';
import { Skeleton } from '../../ui/skeleton';
import { ToastService } from '../../ui/toast';

/** An org's people. With `manage`: invite by email, withdraw an invite, re-role and remove. */
@Component({
  selector: 'app-org-people',
  imports: [Btn, ConfirmDialog, DatePipe, ErrorAlert, Skeleton],
  host: { class: 'flex flex-col gap-7' },
  template: `
    <div class="flex flex-col gap-3">
      <h2 class="gw-h2">Members</h2>
      @if (members.error(); as e) {
        <app-error-alert [problem]="e" />
      } @else if (members.data(); as list) {
        <div class="overflow-x-auto">
          <table class="w-full border-t border-ink text-sm" data-testid="members">
            <thead>
              <tr class="border-b border-ink text-left">
                <th class="gw-label py-2 pr-4 font-semibold">Email</th>
                <th class="gw-label py-2 pr-4 font-semibold">Role</th>
                <th class="gw-label py-2 pr-4 font-semibold">Status</th>
                @if (manage()) {
                  <th class="gw-label py-2 font-semibold"><span class="sr-only">Actions</span></th>
                }
              </tr>
            </thead>
            <tbody>
              @for (m of list; track m.id) {
                <tr
                  class="border-b border-rule"
                  [class.opacity-60]="m.disabled"
                  data-testid="member-row"
                >
                  <td class="py-2.5 pr-4 text-[15px] break-all">
                    {{ m.email }}
                    @if (m.id === me()) {
                      <span class="gw-tag ml-1.5">you</span>
                    }
                  </td>
                  <td class="py-2.5 pr-4">
                    @if (manage() && m.id !== me() && roles().length > 0) {
                      <select
                        [class]="field"
                        [attr.aria-label]="'Role of ' + m.email"
                        [disabled]="busy() === m.id"
                        (change)="changeRole(m, $any($event.target))"
                        data-testid="member-role"
                      >
                        @for (r of roles(); track r.id) {
                          <option [value]="r.id" [selected]="r.id === m.role.id">
                            {{ r.name }}
                          </option>
                        }
                      </select>
                    } @else {
                      {{ m.role.name }}
                    }
                  </td>
                  <td class="py-2.5 pr-4">
                    {{ m.disabled ? 'Disabled' : m.invited ? 'Invited' : 'Active' }}
                  </td>
                  @if (manage()) {
                    <td class="py-2.5 text-right">
                      @if (m.id !== me()) {
                        <button
                          appBtn
                          variant="ghost"
                          size="sm"
                          type="button"
                          [disabled]="busy() === m.id"
                          (click)="askRemove(m)"
                          data-testid="member-remove"
                        >
                          Remove
                        </button>
                      }
                    </td>
                  }
                </tr>
              } @empty {
                <tr>
                  <td colspan="4" class="py-3 text-muted">No one yet.</td>
                </tr>
              }
            </tbody>
          </table>
        </div>
      } @else {
        <app-skeleton kind="rows" [count]="3" />
      }
    </div>

    @if (manage()) {
      <div class="flex flex-col gap-3" data-testid="invites">
        <h2 class="gw-h2">Invite someone</h2>
        <p class="text-[13px] text-muted">
          They sign in with this email address and open the link. It works once, only for that
          address, and for 7 days.
        </p>
        <form
          (submit)="invite($event)"
          novalidate
          class="flex flex-wrap items-end gap-4"
          data-testid="invite-form"
        >
          <label class="gw-label block min-w-[14rem] flex-1"
            >Email
            <input
              [class]="field"
              type="email"
              autocomplete="off"
              placeholder="bea@example.com"
              [value]="email()"
              (input)="email.set($any($event.target).value)"
              data-testid="invite-email"
          /></label>
          <label class="gw-label block"
            >Role
            <select
              [class]="field"
              (change)="roleId.set($any($event.target).value)"
              data-testid="invite-role"
            >
              @for (r of roles(); track r.id) {
                <option [value]="r.id" [selected]="r.id === role()">{{ r.name }}</option>
              }
            </select></label
          >
          <button appBtn type="submit" [disabled]="!ready() || sending()" data-testid="invite-send">
            {{ sending() ? 'Inviting…' : 'Invite' }}
          </button>
        </form>
        @if (error(); as e) {
          <p class="text-sm text-danger" role="alert" data-testid="invite-error">{{ e }}</p>
        }
        @if (made(); as m) {
          <div
            class="flex flex-col gap-2.5 bg-flag/20 p-4 shadow-[inset_3px_0_0_var(--gw-flag)]"
            role="status"
            data-testid="invite-made"
          >
            <p class="text-[15px] font-medium" data-testid="invite-made-note">
              @if (m.mail?.sent) {
                The invitation was emailed to {{ m.invite.email }}. This is the same link.
              } @else if (m.mail) {
                The email to {{ m.invite.email }} failed ({{ mailError(m) }}). Send them this link
                yourself.
              } @else {
                Email is not set up on this server. Send {{ m.invite.email }} this link yourself.
              }
              It is not shown again.
            </p>
            <div class="flex flex-wrap items-center gap-2.5">
              <code
                class="min-w-0 flex-1 bg-surface px-2.5 py-2 font-mono text-xs break-all select-all"
                data-testid="invite-link"
                >{{ m.link }}</code
              >
              <button appBtn variant="ghost" size="sm" type="button" (click)="copy(m.link)">
                Copy
              </button>
              <button appBtn variant="ghost" size="sm" type="button" (click)="made.set(null)">
                Done
              </button>
            </div>
          </div>
        }

        @if (open().length > 0) {
          <table class="w-full border-t border-ink text-sm" data-testid="open-invites">
            <thead>
              <tr class="border-b border-ink text-left">
                <th class="gw-label py-2 pr-4 font-semibold">Invited</th>
                <th class="gw-label py-2 pr-4 font-semibold">Role</th>
                <th class="gw-label py-2 pr-4 font-semibold">Expires</th>
                <th class="gw-label py-2 font-semibold"><span class="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              @for (i of open(); track i.id) {
                <tr class="border-b border-rule" data-testid="invite-row">
                  <td class="py-2.5 pr-4 text-[15px] break-all">{{ i.email }}</td>
                  <td class="py-2.5 pr-4">{{ i.role.name }}</td>
                  <td class="py-2.5 pr-4">{{ i.expiresAt | date: 'mediumDate' }}</td>
                  <td class="py-2.5 text-right">
                    <button
                      appBtn
                      variant="ghost"
                      size="sm"
                      type="button"
                      [disabled]="busy() === i.id"
                      (click)="revoke(i)"
                      data-testid="invite-revoke"
                    >
                      Revoke
                    </button>
                  </td>
                </tr>
              }
            </tbody>
          </table>
        }
      </div>
    }

    <app-confirm-dialog
      [heading]="'Remove ' + (removing()?.email ?? '') + '?'"
      confirmLabel="Remove"
      (confirmed)="remove()"
    >
      They lose this organisation at once: their sessions here end and their API tokens and
      connected agents here stop working. Their account and their other organisations stay.
    </app-confirm-dialog>
  `,
})
export class OrgPeople {
  readonly manage = input.required<boolean>();
  /** The number of people changed, so whoever shows the plan's usage reads it again. */
  readonly changed = output<void>();

  readonly #http = inject(HttpClient);
  readonly #queries = inject(QueryCache);
  readonly #auth = inject(AuthService);
  readonly #toasts = inject(ToastService);
  readonly #clipboard = inject(ClipboardService);
  private readonly dialog = viewChild.required(ConfirmDialog);

  protected readonly field = FIELD;
  protected readonly members = this.#queries.query('org/members', () =>
    firstValueFrom(this.#http.get<{ members: OrgMember[] }>('/v1/org/members')).then(
      (r) => r.members,
    ),
  );
  protected readonly me = computed(() => this.#auth.user()?.id ?? null);

  protected readonly roles = signal<OrgRoleName[]>([]);
  protected readonly open = signal<OrgInvite[]>([]);
  protected readonly email = signal('');
  protected readonly roleId = signal<string | null>(null);
  protected readonly role = computed(
    () => this.roleId() ?? this.roles().find((r) => r.kind === 'member')?.id ?? '',
  );
  protected readonly ready = computed(
    () => this.email().trim().includes('@') && this.role() !== '',
  );
  protected readonly sending = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly made = signal<OrgInviteCreated | null>(null);
  protected readonly busy = signal<string | null>(null);
  protected readonly removing = signal<OrgMember | null>(null);

  constructor() {
    effect(() => {
      if (this.manage()) untracked(() => void this.#loadInvites());
    });
  }

  async #loadInvites(): Promise<void> {
    const shown = this.made()?.invite.id;
    try {
      const r = await firstValueFrom(this.#http.get<OrgInviteList>('/v1/org/invites'));
      this.open.set(r.invites);
      this.roles.set(r.roles);
      const still = shown !== undefined && this.made()?.invite.id === shown;
      if (still && !r.invites.some((i) => i.id === shown)) this.made.set(null);
    } catch (e) {
      this.#toasts.problem('Could not load the invitations', toProblem(e));
    }
  }

  protected mailError(m: OrgInviteCreated): string {
    return m.mail && !m.mail.sent ? m.mail.error : '';
  }

  protected async invite(e: Event): Promise<void> {
    e.preventDefault();
    if (!this.ready() || this.sending()) return;
    this.sending.set(true);
    this.error.set(null);
    try {
      const body = { email: this.email().trim(), roleId: this.role() };
      this.made.set(
        await firstValueFrom(this.#http.post<OrgInviteCreated>('/v1/org/invites', body)),
      );
      this.email.set('');
      await this.#loadInvites();
    } catch (err) {
      const p = toProblem(err);
      this.error.set(p.status === 422 ? issuesOrDetail(p) : p.detail);
    } finally {
      this.sending.set(false);
    }
  }

  protected async revoke(i: OrgInvite): Promise<void> {
    const gone = await this.#row(i.id, `Could not revoke the invitation for ${i.email}`, () =>
      firstValueFrom(this.#http.delete(`/v1/org/invites/${i.id}`)),
    );
    if (gone && this.made()?.invite.id === i.id) this.made.set(null);
    await this.#loadInvites();
  }

  protected async changeRole(m: OrgMember, select: HTMLSelectElement): Promise<void> {
    const roleId = select.value;
    if (roleId === m.role.id) return;
    const saved = await this.#row(m.id, `Could not change the role of ${m.email}`, () =>
      firstValueFrom(this.#http.patch(`/v1/org/members/${m.id}`, { roleId })),
    );
    // The select holds the new value even when the server refused it.
    if (!saved) select.value = m.role.id;
    await this.members.refresh();
  }

  protected askRemove(m: OrgMember): void {
    this.removing.set(m);
    this.dialog().open();
  }

  protected async remove(): Promise<void> {
    const m = this.removing();
    if (!m) return;
    const gone = await this.#row(m.id, `Could not remove ${m.email}`, () =>
      firstValueFrom(this.#http.delete(`/v1/org/members/${m.id}`)),
    );
    if (!gone) return;
    await this.members.refresh();
    this.changed.emit();
  }

  async #row(id: string, failure: string, act: () => Promise<unknown>): Promise<boolean> {
    this.busy.set(id);
    try {
      await act();
      return true;
    } catch (err) {
      this.#toasts.problem(failure, toProblem(err));
      return false;
    } finally {
      this.busy.set(null);
    }
  }

  protected copy(link: string): Promise<void> {
    return this.#clipboard.copy(
      link,
      ['Copied'],
      ['Could not copy', 'Select the link and copy it by hand.'],
    );
  }
}
