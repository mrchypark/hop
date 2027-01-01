import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

export interface McpSettings {
  enabled: boolean;
  running: boolean;
  port: number | null;
  error: 'portUnavailable' | 'invalidPort' | 'readFailed' | 'saveFailed' | null;
}

export interface McpSettingsView {
  settings: McpSettings | null;
  pending: 'read' | 'write' | null;
  syncFailed: boolean;
}

/** One subscription per open preferences dialog. Native state owns both flags. */
export class McpSettingsSession {
  private unlisten?: UnlistenFn;
  private closed = false;
  private revision = 0;
  private state: McpSettingsView = { settings: null, pending: null, syncFailed: false };

  constructor(private readonly render: (view: McpSettingsView) => void) {}

  async start(): Promise<void> {
    try {
      const stop = await listen<McpSettings>('hop-mcp-settings-changed', ({ payload }) => {
        if (this.closed) return;
        this.revision++;
        this.update({ settings: payload });
      });
      if (this.closed) return stop();
      this.unlisten = stop;
    } catch {
      // A broken subscription must not prevent a local stop request.
      this.state.syncFailed = true;
    }
    await this.request();
  }

  async request(enabled?: boolean): Promise<void> {
    if (this.closed || this.state.pending) return;
    const revision = this.revision;
    this.update({ pending: enabled === undefined ? 'read' : 'write' });
    let settings: McpSettings | null;
    try {
      settings = enabled === undefined
        ? await invoke<McpSettings>('get_mcp_settings')
        : await invoke<McpSettings>('set_mcp_enabled', { enabled });
    } catch {
      // A rejected IPC call has no trustworthy status. Do not assume an off/on result.
      settings = null;
    }
    // An event can arrive before its command resolves, followed by a different
    // window's change. Never roll that newer state back to the earlier reply.
    this.update({ pending: null, settings: revision === this.revision ? settings : this.state.settings });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unlisten?.();
  }

  private update(change: Partial<McpSettingsView>): void {
    if (this.closed) return;
    this.state = { ...this.state, ...change };
    this.render(this.state);
  }
}
