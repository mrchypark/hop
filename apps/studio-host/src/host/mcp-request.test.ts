import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installMcpListener } from './mcp-request';

const { invoke, listen } = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ label: 'main', listen }),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke, Channel: class {} }));

let dispose: () => void;
let channel: { onmessage: (payload: object) => Promise<void> };

const execute = vi.fn();
const windowLabel = 'main';
const documentId = 'session-1';
const target = { windowLabel, documentId };

beforeEach(async () => {
  execute.mockReset().mockResolvedValue({ documentId });
  invoke.mockReset().mockImplementation(async command => command === 'is_mcp_request_active' ? true : undefined);
  dispose = await installMcpListener(execute);
  expect(invoke).toHaveBeenCalledExactlyOnceWith('register_mcp_editor', {
    channel: expect.objectContaining({ onmessage: expect.any(Function) }),
  });
  channel = invoke.mock.calls[0][1].channel;
  invoke.mockClear();
});

async function send(tool: string, args: object, expiresAt: unknown = Date.now() + 1000) {
  await channel.onmessage({ requestId: 'id', tool, arguments: args, expiresAt });
  const replies = invoke.mock.calls.filter(([command]) => command === 'complete_mcp_request');
  expect(replies).toHaveLength(1);
  const [[, reply]] = replies;
  expect(reply.requestId).toBe('id');
  return reply;
}

describe('window-scoped MCP listener', () => {
  it('defaults the paragraph range and only replies on the native completion command', async () => {
    expect(listen).not.toHaveBeenCalled();
    expect(await send('hop_read_text', target)).toMatchObject({ result: { documentId }, error: null });
    expect(invoke).toHaveBeenNthCalledWith(1, 'is_mcp_request_active', { requestId: 'id' });
    expect(execute).toHaveBeenCalledWith({
      tool: 'hop_read_text', documentId, section: 0, startParagraph: 0, paragraphCount: 20,
    });
  });

  it('skips a queued edit from before OFF/ON but executes the new request', async () => {
    const edit = { tool: 'hop_insert_text', arguments: { ...target, text: 'a' }, expiresAt: Date.now() + 1000 };
    invoke.mockResolvedValueOnce(false);
    await channel.onmessage({ ...edit, requestId: 'old' });
    expect(invoke).toHaveBeenCalledWith('is_mcp_request_active', { requestId: 'old' });
    expect(execute).not.toHaveBeenCalled();
    await channel.onmessage({ ...edit, requestId: 'new' });
    expect(invoke).toHaveBeenCalledWith('is_mcp_request_active', { requestId: 'new' });
    expect(execute).toHaveBeenCalledExactlyOnceWith({ tool: edit.tool, documentId, text: 'a' });
  });

  it('fails closed without exposing native errors when the activity check fails', async () => {
    invoke.mockRejectedValueOnce(new Error('private detail'));
    expect(await send('hop_save', target)).toMatchObject({ result: null, error: 'Editor request failed.' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('rechecks the deadline after waiting for the native check', async () => {
    vi.useFakeTimers();
    try {
      const pending = send('hop_undo', target);
      vi.advanceTimersByTime(1001);
      expect(await pending).toMatchObject({ result: null, error: 'Editor request expired.' });
      expect(execute).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not execute if disposed while waiting for the native check', async () => {
    const pending = send('hop_undo', target);
    dispose();
    expect(await pending).toMatchObject({ result: null });
    expect(execute).not.toHaveBeenCalled();
  });

  it('ignores channel messages after disposal', async () => {
    dispose();
    await channel.onmessage({
      requestId: 'id', tool: 'hop_new_document', arguments: { windowLabel }, expiresAt: Date.now() + 1000,
    });
    expect(execute).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([
    ['hop_get_document', { windowLabel: 'other' }],
    ['hop_new_document', { ...target }],
    ['hop_read_text', { ...target, paragraphCount: 101 }],
    ['hop_read_text', { ...target, paragraphCount: 0 }],
    ['hop_read_text', { ...target, section: -1 }],
    ['hop_read_text', { ...target, startParagraph: 1.5 }],
    ['hop_read_text', { ...target, section: null }],
    ['hop_insert_text', { ...target, text: '' }],
    ['hop_insert_text', { ...target, text: '한'.repeat(5462) }],
    ['hop_insert_text', { ...target, text: 'a\0b' }],
    ['hop_undo', { ...target, path: 'unexpected' }],
    ['hop_redo', { windowLabel }],
    ['file:open', target],
  ] as const)('rejects invalid %s before dispatch', async (tool, args) => {
    expect(await send(tool, args)).toMatchObject({ result: null, error: expect.any(String) });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([Date.now() - 1, 'tomorrow', NaN])('rejects expired or invalid deadlines', async deadline => {
    expect(await send('hop_new_document', { windowLabel }, deadline)).toMatchObject({ result: null });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it('accepts the full UTF-8 budget and does not retry after a native timeout', async () => {
    invoke.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('timeout'));
    const text = '😀'.repeat(4096);
    await send('hop_insert_text', { ...target, text });
    expect(execute).toHaveBeenCalledExactlyOnceWith({ tool: 'hop_insert_text', documentId, text });
  });

  it('never forwards engine exceptions or document content', async () => {
    execute.mockRejectedValueOnce(new Error('secret content'));
    expect(await send('hop_get_document', { windowLabel })).toMatchObject({
      error: 'Editor request failed.', result: null,
    });
  });
});

describe('MCP save envelopes', () => {
  it('saves only the addressed document without a path', async () => {
    await send('hop_save', target);
    expect(execute).toHaveBeenCalledExactlyOnceWith({ tool: 'hop_save', documentId, requestId: 'id' });
  });

  it.each(['/tmp/새 문서.hwp', 'C:\\Docs\\draft.HWPX', 'D:/Work/test.hwp', '\\\\host\\share\\draft.hwpx'])(
    'passes an absolute destination unchanged: %s', async path => {
      await send('hop_save_as', { ...target, path });
      expect(execute).toHaveBeenCalledExactlyOnceWith({ tool: 'hop_save_as', documentId, path, requestId: 'id' });
    },
  );

  it.each([
    ['hop_save', { windowLabel }],
    ['hop_save', { ...target, requestId: 'forged' }],
    ['hop_save_as', { ...target, path: '/tmp/private.hwp', requestId: 'forged' }],
    ['hop_save', { ...target, path: '/tmp/private.hwp' }],
    ['hop_save_as', { windowLabel, path: '/tmp/private.hwp' }],
    ['hop_save_as', target],
    ['hop_save_as', { ...target, path: '/tmp/private.hwp', overwrite: true }],
    ...[null, 1, '', 'private.hwp', 'C:private.hwp', '/tmp/private.hwp.bak', '/tmp/.hwp',
      '/tmp/private\0file.hwpx', 'file:///tmp/private.hwp'].map(path => ['hop_save_as', { ...target, path }] as const),
  ] as const)('rejects invalid %s without disclosing paths', async (tool, args) => {
    const reply = await send(tool, args);
    expect(reply).toMatchObject({ result: null, error: expect.any(String) });
    expect(reply.error).not.toContain('private');
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('document operation envelopes', () => {
  it('lists operations on Home with no document and the default page', async () => {
    await send('hop_list_operations', { windowLabel });
    expect(execute).toHaveBeenCalledExactlyOnceWith({
      tool: 'hop_list_operations', filter: '', offset: 0, limit: 40,
    });
  });

  it('preserves the filter and accepts a full page', async () => {
    const options = { filter: 'getTextRange', offset: 12, limit: 100 };
    await send('hop_list_operations', { windowLabel, ...options });
    expect(execute).toHaveBeenCalledExactlyOnceWith({ tool: 'hop_list_operations', ...options });
  });

  it('defaults omitted params, leaving operation lookup to the catalog', async () => {
    await send('hop_query', { ...target, operation: 'getSectionCount' });
    expect(execute).toHaveBeenCalledExactlyOnceWith({
      tool: 'hop_query', documentId, operation: 'getSectionCount', params: {},
    });
  });

  it('preserves exact named arguments and nested JSON for the typed operation adapter', async () => {
    const params = { section_idx: 0, path_json: [{ cell_idx: 0 }], text: '한글' };
    const call = { operation: 'insertTextInCellByPath', params };
    await send('hop_edit', { ...target, ...call });
    expect(execute).toHaveBeenCalledExactlyOnceWith({ tool: 'hop_edit', documentId, ...call });
  });

  it('dispatches 32 ordered operations once with per-call defaults', async () => {
    const calls = Array.from({ length: 31 }, (_, i) => ({
      operation: 'insertText', params: { section_idx: 0, para_idx: 0, char_offset: i, text: '가' },
    }));
    const operation = 'insertText';
    await send('hop_batch', { ...target, operations: [...calls, { operation }] });
    expect(execute).toHaveBeenCalledExactlyOnceWith({
      tool: 'hop_batch', documentId, operations: [...calls, { operation, params: {} }],
    });
  });

  it.each([
    ['hop_list_operations', target],
    ['hop_list_operations', { windowLabel, filter: null }],
    ['hop_list_operations', { windowLabel, offset: -1 }],
    ['hop_list_operations', { windowLabel, offset: 2 ** 32 }],
    ['hop_list_operations', { windowLabel, offset: Number.MAX_SAFE_INTEGER + 1 }],
    ['hop_list_operations', { windowLabel, limit: 0 }],
    ['hop_list_operations', { windowLabel, limit: 101 }],
    ['hop_list_operations', { windowLabel, limit: 1.1 }],
    ['hop_query', { windowLabel, operation: 'getSectionCount' }],
    ['hop_query', { ...target, operation: '   ' }],
    ['hop_query', { ...target, operation: 'constructor' }],
    ['hop_query', { ...target, operation: '__proto__' }],
    ['hop_query', { ...target, operation: 'prototype' }],
    ['hop_query', { ...target, operation: 'doc.read' }],
    ['hop_query', { ...target, operation: 'getSectionCount', params: null }],
    ['hop_edit', { ...target, operation: 'insertText', params: [] }],
    ['hop_edit', { ...target, operation: 'insertText', path: 'private' }],
    ['hop_batch', { ...target, operations: {} }],
    ['hop_batch', { ...target, operations: [] }],
    ['hop_batch', { ...target, operations: Array(33).fill({ operation: 'insertText' }) }],
    ['hop_batch', { ...target, operations: [{ operation: 'insertText' }, null] }],
    ['hop_batch', { ...target, operations: [{ operation: 'insertText', documentId }] }],
    ['hop_batch', { ...target, operations: [{ operation: 'insertText', params: 'private' }] }],
  ] as const)('rejects malformed %s before any operation runs', async (tool, args) => {
    const reply = await send(tool, args);
    expect(reply.result).toBeNull();
    expect(reply.error).not.toContain('private');
    expect(execute).not.toHaveBeenCalled();
  });

  it('bounds the serialized UTF-8 response, not the JS character count', async () => {
    execute.mockResolvedValueOnce({ result: '한'.repeat(5_600_000) });
    expect(await send('hop_query', { ...target, operation: 'getSectionCount' })).toMatchObject({
      error: 'Editor response exceeds 16 MiB.', result: null,
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe('byte-only import envelope', () => {
  it.each(['hwp', 'hwpx'])('passes %s bytes to the editor without decoding or assigning an ID', async format => {
    const data = 'AAECAw==';
    await send('hop_import_document', { windowLabel, format, data });
    expect(execute).toHaveBeenCalledExactlyOnceWith({ tool: 'hop_import_document', format, data });
  });

  it.each([
    { format: 'pdf', data: 'YQ==' },
    { format: 'hwp', data: 'YQ==', path: 'private' },
    { format: 'hwpx', data: 'YQ==', documentId },
    { format: 'hwp', data: '' },
    { format: 'hwpx', data: 'YQ=' },
    { format: 'hwp', data: 'Y=Q=' },
    { format: 'hwp', data: 'Y===' },
    { format: 'hwp', data: 'YR==' },
    { format: 'hwpx', data: 'YWF=' },
    { format: 'hwp', data: 'YQ\n=' },
    { format: 'hwp', data: 'YQ-_' },
    { format: 'hwpx', data: [1] },
  ])('rejects malformed import %#', async options => {
    expect(await send('hop_import_document', { windowLabel, ...options })).toMatchObject({ result: null });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([true, false])('counts padding at the 8 MiB boundary (accepted: %s)', async accepted => {
    const data = 'AAAA'.repeat(2_796_202) + (accepted ? 'AAA=' : 'AAAA');
    const reply = await send('hop_import_document', { windowLabel, format: 'hwp', data });
    expect(reply.error).toBe(accepted ? null : 'Document exceeds 8 MiB.');
    expect(execute).toHaveBeenCalledTimes(accepted ? 1 : 0);
  });
});
