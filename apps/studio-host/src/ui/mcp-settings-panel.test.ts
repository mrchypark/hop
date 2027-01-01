import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '@/upstream/i18n';
import type { McpSettings } from '../host/mcp-settings';
import { McpSettingsPanel } from './mcp-settings-panel';
import { DesktopOptionsDialog } from './desktop-options-dialog';

const { invoke, listen } = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen }));
const { hide, confirm } = vi.hoisted(() => ({ hide: vi.fn(), confirm: vi.fn() }));
vi.mock('@/upstream/ui', () => ({
  OptionsDialog: class {
    afterClose?: () => void;
    createBody() { return this.dialog; }
    dialog = document.createElement('div');
    hide() { hide(); this.afterClose?.(); }
    onConfirm() { confirm(); }
  },
}));

const off: McpSettings = { enabled: false, running: false, port: 12345, error: null };
const on: McpSettings = { ...off, enabled: true, running: true };

class Control {
  className = '';
  dataset = {};
  attributes: Record<string, string> = {};
  textContent = '';
  value = '';
  hidden = false;
  disabled = false;
  onclick: (() => void) | null = null;
  append = vi.fn();
  focus = vi.fn();
  select = vi.fn();
  contains = vi.fn(() => false);
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  addEventListener(type: string, listener: () => void) {
    if (type === 'click') this.onclick = listener;
  }
}

const change = (payload: McpSettings) => listen.mock.calls[0][1]({ payload });
const stop = vi.fn();
let panel: McpSettingsPanel;
let controls: Control[];
const find = (name: string) => controls.find(control => control.className === name)!;
const toggle = () => find('mcp-toggle');
const retry = () => find('dialog-btn mcp-retry');
const address = () => find('dialog-input');
const status = () => find('mcp-status').textContent;
const error = () => find('mcp-error').textContent;

beforeEach(() => {
  controls = [];
  vi.stubGlobal('document', {
    createElement: () => {
      const control = new Control();
      controls.push(control);
      return control;
    },
  });
  invoke.mockReset().mockResolvedValue(off);
  listen.mockReset().mockResolvedValue(stop);
  panel = new McpSettingsPanel();
});

describe('desktop preferences dismissal', () => {
  class TestDialog extends DesktopOptionsDialog {
    buildTestBody() { this.createBody(); }
    accept() { this.onConfirm(); this.hide(); }
  }

  function buildDialog() {
    controls = [];
    const dialog = new TestDialog();
    const tabs = new Control();
    const buttons = ['close', 'OK', 'cancel', 'font', 'file', 'mcp'].map(() => new Control());
    const root = controls[0];
    Object.assign(root, {
      querySelector: (selector: string) => selector === '.dialog-tabs' ? tabs : buttons[0],
      querySelectorAll: (selector: string) => {
        expect(selector).toContain('.dialog-close');
        expect(selector).toContain('.dialog-footer button');
        expect(selector).toContain('.dialog-tab');
        return buttons.filter(button => !button.disabled);
      },
    });
    Object.assign(tabs, { querySelectorAll: () => [] });
    const add = vi.fn();
    const remove = vi.fn();
    Object.assign(document, { addEventListener: add, removeEventListener: remove });
    dialog.buildTestBody();
    find('dialog-tab').onclick!();
    return { dialog, buttons, keydown: add.mock.calls[0][1], remove };
  }

  it('allows dismissal during a read even after an enabled event arrives', async () => {
    let resolve!: (value: McpSettings) => void;
    invoke.mockImplementationOnce(() => new Promise<McpSettings>(done => { resolve = done; }));
    const { dialog, buttons } = buildDialog();
    await Promise.resolve();
    change(on);
    expect(buttons.every(button => !button.disabled)).toBe(true);
    dialog.hide();
    expect(hide).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
    resolve(off);
    await Promise.resolve();
  });

  it('keeps failures visible and does not commit other options until a write completes', async () => {
    invoke.mockResolvedValueOnce(on);
    const { dialog, buttons } = buildDialog();
    await Promise.resolve();
    await Promise.resolve();
    const failure = { ...on, running: false, error: 'saveFailed' } as const;
    invoke.mockResolvedValueOnce(failure);
    toggle().onclick!();
    change(failure);
    expect(buttons.every(button => button.disabled)).toBe(true);
    dialog.hide(); // Escape, close and cancel all call hide().
    dialog.accept();
    expect(hide).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(error()).toContain('다시 켜질 수');
    expect(buttons.every(button => !button.disabled)).toBe(true);
    retry().onclick!();
    dialog.hide();
    expect(hide).not.toHaveBeenCalled();
    await Promise.resolve();
    dialog.accept();
    expect(confirm).toHaveBeenCalledOnce();
    expect(hide).toHaveBeenCalledOnce();
  });

  it('only blocks held Enter inside the MCP panel and releases its handler on close', () => {
    const { dialog, keydown, remove } = buildDialog();
    const event = { key: 'Enter', target: toggle(), preventDefault: vi.fn(), repeat: false };
    const root = find('dialog-tab-panel opt-tab-panel mcp-settings');
    root.contains.mockReturnValue(true);
    keydown(event);
    expect(event.preventDefault).not.toHaveBeenCalled();
    event.repeat = true;
    keydown(event);
    root.contains.mockReturnValue(false);
    keydown(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    dialog.hide();
    expect(remove).toHaveBeenCalledWith('keydown', keydown, true);
  });
});

afterEach(() => {
  panel.session.close();
  setLocale('ko');
  vi.unstubAllGlobals();
});

describe('MCP preferences', () => {
  it('loads a fresh snapshot, exposes the warning and copies only a running endpoint', async () => {
    expect(toggle().disabled).toBe(true);
    expect(toggle().attributes).toMatchObject({ role: 'switch', 'aria-describedby': expect.stringContaining('mcp-warning') });
    expect(find('mcp-warning').textContent).toMatch(/인증 없이.*읽.*편집.*저장/);
    invoke.mockResolvedValueOnce(on);
    await panel.session.start();
    expect(listen).toHaveBeenCalledWith('hop-mcp-settings-changed', expect.any(Function));
    expect(invoke).toHaveBeenCalledExactlyOnceWith('get_mcp_settings');
    expect(toggle().attributes['aria-checked']).toBe('true');
    expect(status()).toBe('실행 중');
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const copy = controls.find(c => c.textContent === '주소 복사')!;
    await copy.onclick!();
    expect(writeText).toHaveBeenCalledWith('http://127.0.0.1:12345/mcp');
    expect(find('mcp-feedback').textContent).toContain('복사했습니다');
    writeText.mockRejectedValueOnce(new Error());
    await copy.onclick!();
    expect(address().select).toHaveBeenCalled();
    change(off);
    expect(toggle().attributes['aria-checked']).toBe('false');
    expect(address().value).toBe('');
    expect(find('mcp-endpoint').hidden).toBe(true);
    expect(find('mcp-feedback').textContent).toBe('');
  });

  it('waits for native confirmation and never reports a busy port as running', async () => {
    await panel.session.start();
    invoke.mockResolvedValueOnce({ ...off, error: 'portUnavailable' });
    toggle().onclick!();
    expect(invoke).toHaveBeenLastCalledWith('set_mcp_enabled', { enabled: true });
    expect(toggle().onclick).toBeNull();
    expect(toggle().attributes['aria-checked']).toBe('false');
    await Promise.resolve();
    expect(error()).toContain('포트');
    expect(status()).toBe('중지됨');
    expect(address().value).toBe('');
    change({ ...on, running: false, error: 'portUnavailable' });
    expect(toggle().attributes['aria-checked']).toBe('true');
    expect(status()).toBe('중지됨');
    expect(retry().hidden).toBe(false);
    invoke.mockResolvedValueOnce(on);
    retry().onclick!();
    expect(invoke).toHaveBeenLastCalledWith('set_mcp_enabled', { enabled: true });
    await Promise.resolve();
    expect(status()).toBe('실행 중');
    expect(error()).toBe('');
  });

  it('distinguishes stopped from saved when disabling fails to persist', async () => {
    invoke.mockResolvedValueOnce(on).mockResolvedValueOnce({ ...on, running: false, error: 'saveFailed' });
    await panel.session.start();
    toggle().onclick!();
    expect(invoke).toHaveBeenLastCalledWith('set_mcp_enabled', { enabled: false });
    await Promise.resolve();
    expect(status()).toBe('중지됨');
    expect(error()).toContain('다시 켜질 수');
    expect(address().value).toBe('');
    retry().onclick!();
    expect(invoke).toHaveBeenLastCalledWith('set_mcp_enabled', { enabled: false });
    await Promise.resolve();
    expect(toggle().attributes['aria-checked']).toBe('false');
    expect(error()).toBe('');
  });

  it('keeps the server off and reports a failed enable when the preference cannot be saved', async () => {
    await panel.session.start();
    invoke.mockResolvedValueOnce({ ...off, error: 'saveFailed' });
    toggle().onclick!();
    await Promise.resolve();
    expect(toggle().attributes['aria-checked']).toBe('false');
    expect(status()).toBe('중지됨');
    expect(error()).toContain('저장하지 못했습니다');
    expect(find('mcp-endpoint').hidden).toBe(true);
  });

  it('warns about unavailable sync without blocking a local stop', async () => {
    listen.mockRejectedValueOnce(new Error());
    invoke.mockResolvedValueOnce(on);
    await panel.session.start();
    const warning = controls.find(c => c.textContent.includes('다른 창'))!;
    expect(warning.hidden).toBe(false);
    toggle().onclick!();
    expect(invoke).toHaveBeenLastCalledWith('set_mcp_enabled', { enabled: false });
    await Promise.resolve();
    expect(status()).toBe('중지됨');
  });

  it('localizes native failures and allows a fresh read after IPC rejection', async () => {
    setLocale('en');
    controls = [];
    panel = new McpSettingsPanel();
    expect(find('mcp-warning').textContent).toContain('without authentication');
    invoke.mockRejectedValueOnce(new Error('internal details'));
    await panel.session.start();
    expect(status()).toBe('Status unknown');
    expect(toggle().disabled).toBe(true);
    expect(retry().textContent).toBe('Check status again');
    retry().onclick!();
    await Promise.resolve();
    expect(invoke).toHaveBeenLastCalledWith('get_mcp_settings');
    change({ ...off, error: 'invalidPort', port: null });
    expect(error()).toContain('Invalid HOP_MCP_PORT');
    change({ ...off, error: 'readFailed' });
    expect(error()).toContain('Could not read');
  });

  it('does not overwrite later events with stale read or write responses', async () => {
    let resolve!: (value: McpSettings) => void;
    invoke.mockImplementation(() => new Promise<McpSettings>(done => { resolve = done; }));
    const starting = panel.session.start();
    await Promise.resolve();
    change(on);
    resolve(off);
    await starting;
    expect(status()).toBe('실행 중');
    toggle().onclick!();
    change(off);
    change(on);
    resolve(off);
    await Promise.resolve();
    expect(status()).toBe('실행 중');
    expect(toggle().attributes['aria-disabled']).toBe('false');
  });

  it('unsubscribes even if closed before registration finishes', async () => {
    const starting = panel.session.start();
    panel.session.close();
    await starting;
    expect(stop).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalled();
  });
});
