import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import init, { HwpDocument } from '../../vendor/rhwp-core/rhwp.js';
import { McpSaveError, mcpSaveData } from './mcp-save';
import { TauriBridge, type DesktopSaveResult } from './tauri-bridge';

const invoke = vi.hoisted(() => vi.fn());
const title = vi.hoisted(() => vi.fn(async (_title: string) => {}));
const dialog = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ setTitle: title }) }));
vi.mock('@tauri-apps/plugin-fs', () => ({}));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: dialog, save: dialog, message: dialog }));
vi.mock('@/upstream/ui', () => ({ showHwpPasswordDialog: dialog }));

const { readFileSync } = await vi.importActual<{ readFileSync: (path: URL) => Uint8Array }>('node:fs');
const docId = 'same-session';
const requestId = 'save-as-id';
const commit = vi.fn();
let bridge: TauriBridge;

beforeAll(async () => {
  await init({ module_or_path: readFileSync(new URL('../../vendor/rhwp-core/rhwp_bg.wasm', import.meta.url)) });
});

beforeEach(async () => {
  commit.mockReset();
  vi.stubGlobal('document', { title: '' });
  invoke.mockImplementation(async (command: string, args: unknown) => {
    if (command === 'create_document') return {
      docId, fileName: 'Untitled.hwp', format: 'hwp', revision: 4, dirty: false,
    };
    if (command === 'save_mcp_document') return commit(args);
    if (command === 'mark_document_dirty' || command === 'note_finder_recent_document') return;
    throw new Error('Unexpected IPC');
  });
  bridge = new TauriBridge();
  await bridge.createNewDocumentAsync();
  bridge.insertText(0, 0, 0, '초안 🌊');
  bridge.markDocumentDirty();
});

afterEach(() => {
  bridge.releaseDocument();
  vi.unstubAllGlobals();
  expect(dialog).not.toHaveBeenCalled();
});

function saved(sourcePath: string, revision = 5): DesktopSaveResult {
  return {
    docId, sourcePath, revision, format: sourcePath.toLowerCase().endsWith('.hwpx') ? 'hwpx' : 'hwp',
    dirty: false, warnings: [],
  };
}

function reopen(index: number, format: string, expected: string) {
  const { data } = commit.mock.calls[index][0];
  const doc = new HwpDocument(Uint8Array.from(atob(data), c => c.charCodeAt(0)));
  try {
    expect(doc.getSourceFormat()).toBe(format);
    expect(doc.getTextRange(0, 0, 0, doc.getParagraphLength(0, 0))).toBe(expected);
  } finally {
    doc.free();
  }
}

describe('noninteractive MCP save', () => {
  it.each(['/tmp/보고서.hwp', 'C:\\work\\보고서.HWPX'])('reopens both live saves for %s', async path => {
    const first = saved(path);
    const hook = vi.fn();
    bridge.onBeforeExport = hook;
    commit.mockImplementation(async args => saved(path, args.expectedRevision + 1));
    expect(await bridge.saveDocumentFromMcp(path, requestId)).toEqual(first);
    expect(commit).toHaveBeenCalledWith({
      requestId, docId, expectedRevision: 4, targetPath: path, data: expect.any(String),
    });
    reopen(0, first.format, '초안 🌊');
    expect(bridge.currentDocumentId).toBe(docId);
    expect(bridge.getSourceFormat()).toBe(first.format);
    expect(bridge.hasUnsavedChanges()).toBe(false);
    expect(document.title).toBe(first.format === 'hwpx' ? '보고서.HWPX - HOP' : '보고서.hwp - HOP');
    expect(title).toHaveBeenLastCalledWith(document.title);
    expect(invoke).toHaveBeenCalledWith('note_finder_recent_document', { path });

    bridge.insertText(0, 0, 0, '수정 ');
    bridge.markDocumentDirty();
    await bridge.saveDocumentFromMcp(null, 'save-id');
    expect(commit).toHaveBeenLastCalledWith({
      requestId: 'save-id', docId, expectedRevision: 5, targetPath: null, data: expect.any(String),
    });
    expect(hook).toHaveBeenCalledTimes(2);
    reopen(1, first.format, '수정 초안 🌊');
  });

  it('rejects unbound saves, invalid paths, encryption and untracked replacement handles', async () => {
    await expect(bridge.saveDocumentFromMcp(null, requestId)).rejects.toThrow('hop_save_as');
    for (const path of ['file.hwp', '/tmp/other.pdf', '/tmp/name\0.hwp']) {
      await expect(bridge.saveDocumentFromMcp(path, requestId)).rejects.toThrow(McpSaveError);
    }
    bridge.requiresPasswordForSave = true;
    await expect(bridge.saveDocumentFromMcp('/tmp/new.hwp', requestId)).rejects.toThrow('encrypted');
    bridge.releaseDocument();
    await expect(bridge.saveDocumentFromMcp('/tmp/new.hwp', requestId)).rejects.toThrow('No open document');
    expect(commit).not.toHaveBeenCalled();
    expect(bridge.isDocumentOperationPending).toBe(false);
  });

  it('rejects reported content loss or an unavailable report without sending bytes or diagnostics', async () => {
    const exportHwp = vi.spyOn(bridge, 'exportHwpWithReport');
    exportHwp.mockReturnValueOnce({
      bytes: new Uint8Array([1]),
      contentLoss: { schemaVersion: 1, outputFormat: 'hwp', count: 1, losses: [{
        code: 'controlOmitted', subject: 'control', path: 'private', reason: 'unsupportedByOutputFormat',
      }] },
    }).mockImplementationOnce(() => { throw new Error('private'); });
    await expect(bridge.saveDocumentFromMcp('/tmp/new.hwp', requestId)).rejects.toThrow('lose document content');
    await expect(bridge.saveDocumentFromMcp('/tmp/new.hwp', requestId)).rejects.toThrow('export the current document safely');
    expect(commit).not.toHaveBeenCalled();
    expect(bridge.hasUnsavedChanges()).toBe(true);
  });

  it('keeps the session and revision on IPC failure, forwarding only known messages', async () => {
    const before = document.title;
    for (const error of ['Save target already exists.', 'Private text.', new Error('/private/secret')]) {
      commit.mockRejectedValueOnce(error);
      await expect(bridge.saveDocumentFromMcp('/tmp/file.hwpx', requestId)).rejects.toMatchObject({
        message: error === 'Save target already exists.' ? error : 'Could not save document.',
      });
      expect(commit).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: 4 }));
      expect(bridge.hasUnsavedChanges()).toBe(true);
      expect(document.title).toBe(before);
      expect(bridge.getSourceFormat()).toBe('hwp');
      expect(bridge.isDocumentOperationPending).toBe(false);
    }
    await expect(bridge.saveDocumentFromMcp(null, requestId)).rejects.toThrow('hop_save_as');
    expect(invoke).not.toHaveBeenCalledWith('note_finder_recent_document', expect.anything());
  });

  it('excludes GUI operations and never applies a stale native reply', async () => {
    let finish!: (result: DesktopSaveResult) => void;
    commit.mockReturnValueOnce(new Promise<DesktopSaveResult>(resolve => { finish = resolve; }));
    const pending = bridge.saveDocumentFromMcp('/tmp/out.hwp', requestId);
    expect(bridge.isDocumentOperationPending).toBe(true);
    await expect(bridge.saveDocumentFromCommand()).rejects.toThrow();
    expect(await bridge.confirmWindowClose()).toBe(false);
    bridge.releaseDocument();
    finish(saved('/tmp/out.hwp'));
    await expect(pending).rejects.toThrow('Document changed');
    expect(bridge.isDocumentOperationPending).toBe(false);
    expect(bridge.currentDocumentId).toBeNull();
  });

  it('encodes a multi-chunk artifact without intermediate padding', () => {
    const bytes = Uint8Array.from({ length: 150_001 }, (_, i) => i % 256);
    vi.spyOn(bridge, 'exportHwpxWithReport').mockReturnValueOnce({
      bytes, contentLoss: { schemaVersion: 1, outputFormat: 'hwpx', count: 0, losses: [] },
    });
    const data = mcpSaveData(bridge, 'hwpx');
    expect(Uint8Array.from(atob(data), c => c.charCodeAt(0)).every((b, i) => bytes[i] === b)).toBe(true);
    expect(atob(data)).toHaveLength(bytes.length);
  });
});
