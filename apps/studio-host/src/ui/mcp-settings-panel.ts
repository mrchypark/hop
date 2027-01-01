import { t } from '../hop-i18n';
import { McpSettingsSession, type McpSettingsView } from '../host/mcp-settings';

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

export class McpSettingsPanel {
  readonly root = element('section', 'dialog-tab-panel opt-tab-panel mcp-settings');
  readonly session = new McpSettingsSession(view => this.render(view));
  private readonly toggle = element('button', 'mcp-toggle', t('hop.mcp.enable'));
  private readonly status = element('span', 'mcp-status', t('hop.mcp.loading'));
  private readonly error = element('p', 'mcp-error');
  private readonly retry = element('button', 'dialog-btn mcp-retry');
  private readonly endpointRow = element('div', 'mcp-endpoint');
  private readonly address = element('input', 'dialog-input');
  private readonly feedback = element('p', 'mcp-feedback');
  private readonly syncWarning = element('p', 'mcp-error', t('hop.mcp.syncFailed'));

  constructor(private readonly onWriting?: (writing: boolean) => void) {
    this.root.id = 'hop-mcp-settings';
    this.root.dataset.tab = 'mcp';
    this.root.setAttribute('aria-label', 'MCP');
    const group = element('div', 'dialog-section');
    const heading = element('div', 'mcp-heading');
    this.toggle.type = 'button';
    this.toggle.setAttribute('role', 'switch');
    this.toggle.setAttribute('aria-checked', 'false');
    this.toggle.setAttribute('aria-describedby', 'mcp-warning mcp-scope mcp-status');
    this.toggle.disabled = true;
    this.status.id = 'mcp-status';
    this.status.setAttribute('role', 'status');
    heading.append(this.toggle, this.status);
    const scope = element('p', 'mcp-scope', t('hop.mcp.scope'));
    scope.id = 'mcp-scope';
    const warning = element('p', 'mcp-warning', t('hop.mcp.warning'));
    warning.id = 'mcp-warning';
    this.error.setAttribute('role', 'alert');
    this.retry.type = 'button';
    this.retry.hidden = true;
    this.syncWarning.hidden = true;
    this.buildEndpoint();
    group.append(heading, scope, this.error, this.retry, this.endpointRow, this.feedback);
    this.root.append(group, warning, this.syncWarning);
  }

  private buildEndpoint(): void {
    this.endpointRow.hidden = true;
    this.address.readOnly = true;
    this.address.setAttribute('aria-label', t('hop.mcp.address'));
    this.address.addEventListener('focus', () => this.address.select());
    const copy = element('button', 'dialog-btn', t('hop.mcp.copy'));
    copy.type = 'button';
    copy.addEventListener('click', async () => {
      const url = this.address.value;
      if (!url) return;
      try {
        await navigator.clipboard.writeText(url);
        if (this.address.value === url) this.feedback.textContent = t('hop.mcp.copied');
      } catch {
        if (this.address.value !== url) return;
        this.address.focus();
        this.address.select();
        this.feedback.textContent = t('hop.mcp.copyManually');
      }
    });
    this.feedback.setAttribute('role', 'status');
    this.endpointRow.append(this.address, copy);
  }

  private render({ settings, pending, syncFailed }: McpSettingsView): void {
    this.onWriting?.(pending === 'write');
    const focused = document.activeElement;
    this.syncWarning.hidden = !syncFailed;
    this.toggle.disabled = !settings;
    this.toggle.setAttribute('aria-checked', String(settings?.enabled ?? false));
    this.toggle.setAttribute('aria-disabled', String(!settings || !!pending));
    this.toggle.onclick = settings && !pending ? () => void this.session.request(!settings.enabled) : null;
    this.status.dataset.running = String(!pending && !!settings?.running);
    if (pending) this.status.textContent = t(pending === 'write' ? 'hop.mcp.applying' : 'hop.mcp.loading');
    else if (!settings) this.status.textContent = t('hop.mcp.unknown');
    else this.status.textContent = t(settings.running ? 'hop.mcp.running' : 'hop.mcp.stopped');

    this.feedback.textContent = '';
    const url = settings?.running && settings.port ? `http://127.0.0.1:${settings.port}/mcp` : '';
    this.address.value = url;
    this.endpointRow.hidden = !url;
    this.renderError({ settings, pending });
    if (focused && ((this.endpointRow.hidden && this.endpointRow.contains(focused))
        || (focused === this.retry && this.retry.hidden) || (focused === this.toggle && !settings))) {
      (settings ? this.toggle : this.retry).focus();
    }
  }

  private renderError({ settings, pending }: Pick<McpSettingsView, 'settings' | 'pending'>): void {
    this.retry.setAttribute('aria-disabled', String(!!pending));
    if (pending) return;
    this.error.textContent = settings?.error ? t(`hop.mcp.${settings.error}`) : '';
    if (!settings) {
      this.showRetry(t('hop.mcp.refresh'));
    } else if (settings.error === 'portUnavailable' && settings.enabled && !settings.running) {
      this.showRetry(t('hop.mcp.retryStart'), true);
    } else if (settings.error === 'saveFailed' && !settings.running && settings.enabled) {
      this.error.textContent = t('hop.mcp.stopNotSaved');
      this.showRetry(t('hop.mcp.saveOff'), false);
    } else if (settings.error === 'readFailed') {
      this.showRetry(t('hop.mcp.saveOff'), false);
    } else {
      this.retry.hidden = true;
    }
  }

  private showRetry(label: string, enabled?: boolean): void {
    this.retry.hidden = false;
    this.retry.textContent = label;
    this.retry.onclick = () => void this.session.request(enabled);
  }
}
