import { OptionsDialog } from '@/upstream/ui';
import { t } from '../hop-i18n';
import { McpSettingsPanel } from './mcp-settings-panel';

export class DesktopOptionsDialog extends OptionsDialog {
  private writing = false;
  private lockedButtons: HTMLButtonElement[] = [];

  protected override createBody(): HTMLElement {
    const body = super.createBody();
    this.dialog.setAttribute('role', 'dialog');
    this.dialog.setAttribute('aria-modal', 'true');
    this.dialog.setAttribute('aria-label', t('dialog.options.title'));
    this.dialog.querySelector('.dialog-close')?.setAttribute('aria-label', t('hop.common.close'));

    // Use the existing delegated tab handler so font and file preferences stay intact.
    const tabs = body.querySelector<HTMLElement>('.dialog-tabs')!;
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'dialog-tab';
    tab.dataset.tab = 'mcp';
    tab.textContent = 'MCP';
    const panel = new McpSettingsPanel(writing => this.setWriting(writing));
    tab.setAttribute('aria-controls', panel.root.id);
    tabs.append(tab);
    body.append(panel.root);
    const syncTabs = () => {
      for (const button of tabs.querySelectorAll('.dialog-tab')) {
        button.setAttribute('aria-pressed', String(button.classList.contains('active')));
      }
    };
    syncTabs();
    tabs.addEventListener('click', syncTabs);
    tab.addEventListener('click', () => void panel.session.start(), { once: true });
    // Native button activation is intentional; a held Enter must not toggle
    // again as soon as the first write finishes or a retry moves focus.
    const preventRepeat = (event: KeyboardEvent) => {
      if (event.key === 'Enter' && event.repeat && panel.root.contains(event.target as Node)) {
        event.preventDefault();
      }
    };
    document.addEventListener('keydown', preventRepeat, true);
    this.afterClose = () => {
      document.removeEventListener('keydown', preventRepeat, true);
      panel.session.close();
    };
    return body;
  }

  private setWriting(writing: boolean): void {
    if (this.writing === writing) return;
    this.writing = writing;
    if (writing) {
      this.lockedButtons = [...this.dialog.querySelectorAll<HTMLButtonElement>(
        '.dialog-close:enabled, .dialog-footer button:enabled, .dialog-tab:enabled',
      )];
    }
    for (const button of this.lockedButtons) button.disabled = writing;
    if (!writing) this.lockedButtons = [];
  }

  override hide(): void {
    if (!this.writing) super.hide();
  }

  // OK commits unrelated preferences before ModalDialog calls hide().
  protected override onConfirm(): void {
    if (!this.writing) super.onConfirm();
  }

  // ModalDialog intercepts Tab before the browser can advance focus.
  protected override onTabKey(event: KeyboardEvent): boolean {
    const controls = [...this.dialog.querySelectorAll<HTMLElement>(
      'button:enabled, input:enabled, select:enabled, textarea:enabled',
    )].filter(control => control.getClientRects().length > 0);
    if (!controls.length) return false;
    const index = controls.indexOf(document.activeElement as HTMLElement);
    const next = (index + (event.shiftKey ? -1 : 1) + controls.length) % controls.length;
    controls[next].focus();
    return true;
  }
}
