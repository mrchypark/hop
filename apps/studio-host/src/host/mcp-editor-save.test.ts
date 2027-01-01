import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import init from '../../vendor/rhwp-core/rhwp.js';
import { TauriBridge } from '../core/tauri-bridge';
import { DocumentDirtyState, EventBus } from '../upstream/core';
import type { InputHandler } from '../upstream/editor';
import { createMcpEditor } from './mcp-editor';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ setTitle: async () => {} }) }));
vi.mock('@tauri-apps/plugin-fs', () => ({}));
vi.mock('@/upstream/ui', () => ({}));

const { readFileSync } = await vi.importActual<{ readFileSync: (path: URL) => Uint8Array }>('node:fs');
const documentId = 'session';
const save = { tool: 'hop_save', documentId, requestId: 'save-id' } as const;
const saveAs = { tool: 'hop_save_as', documentId, requestId: 'save-as-id', path: '/private/report.hwpx' } as const;
const result = {
  docId: documentId, sourcePath: saveAs.path, format: 'hwpx', revision: 2, dirty: false,
  warnings: ['private warning'],
};

beforeAll(async () => {
  await init({ module_or_path: readFileSync(new URL('../../vendor/rhwp-core/rhwp_bg.wasm', import.meta.url)) });
});
beforeEach(() => { vi.stubGlobal('document', { title: '' }); });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function setup() {
  const wasm = new TauriBridge();
  onTestFinished(() => wasm.releaseDocument());
  const eventBus = new EventBus();
  const documentState = new DocumentDirtyState(eventBus);
  const commit = vi.fn(async () => result);
  invoke.mockImplementation(async (command: string) => {
    if (command === 'create_document') return {
      docId: documentId, fileName: 'Draft.hwp', format: 'hwp', revision: 1, dirty: false,
    };
    if (command === 'save_mcp_document') return commit();
    if (command === 'mark_document_dirty' || command === 'note_finder_recent_document') return;
    throw new Error('Unexpected native call: ' + command);
  });
  await wasm.createNewDocumentAsync();
  // Mirror main.ts: repeated mutations of an already dirty document do not
  // trigger document-dirty-changed, and only a saved event clears UI dirty.
  const saved = vi.fn(() => documentState.markClean('save'));
  eventBus.on('desktop-document-saved', saved);
  eventBus.on('document-changed', () => documentState.markDirty());
  eventBus.on('document-mutated', () => documentState.markDirty());
  eventBus.on('document-dirty-changed', () => { if (documentState.isDirty()) wasm.markDocumentDirty(); });
  wasm.insertText(0, 0, 0, 'live edits');
  eventBus.emit('document-changed');
  const isBusy = vi.fn(() => false);
  const input = {
    canUndo: () => true, canRedo: () => false, hasDeferredPaginationPending: () => false,
  } as InputHandler;
  const execute = createMcpEditor({
    wasm, input, eventBus, documentState, isBusy, isHome: () => false,
    createNewDocument: vi.fn(), initializeImport: vi.fn(), render: vi.fn(),
  });
  return { execute, eventBus, documentState, wasm, saved, commit, isBusy };
}

describe('MCP live save', () => {
  it('rebinds the same editor and saves again without leaking paths, revision or warnings', async () => {
    const h = await setup();
    const metadata = { documentId, pageCount: 1, sectionCount: 1, dirty: false, canUndo: true, canRedo: false, format: 'hwpx' };
    await expect(h.execute(saveAs)).resolves.toEqual(metadata);
    expect(invoke).toHaveBeenCalledWith('save_mcp_document', expect.objectContaining({
      requestId: saveAs.requestId, docId: documentId, expectedRevision: 1, targetPath: saveAs.path,
    }));
    expect(document.title).toBe('report.hwpx - HOP');
    expect(h.saved).toHaveBeenCalledExactlyOnceWith(result);
    h.eventBus.emit('document-mutated');
    expect(document.title).toContain('•');
    await expect(h.execute(save)).resolves.toEqual(metadata);
    expect(h.saved).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenCalledWith('save_mcp_document', expect.objectContaining({
      requestId: save.requestId, docId: documentId, expectedRevision: 2, targetPath: null,
    }));
  });

  it.each([
    ['MCP is disabled.', 'MCP is disabled.'],
    ['Unknown or expired editor request.', 'Could not save document.'],
  ])('keeps the document dirty on a rejected native commit: %s', async (reason, message) => {
    const h = await setup();
    h.commit.mockRejectedValueOnce(reason);
    await expect(h.execute(saveAs)).rejects.toThrow(message);
    expect(h.commit).toHaveBeenCalledOnce();
    expect(h.saved).not.toHaveBeenCalled();
    expect(h.documentState.isDirty()).toBe(true);
    expect(h.wasm.hasUnsavedChanges()).toBe(true);
  });

  it('rejects stale and busy requests before entering the bridge lock', async () => {
    const h = await setup();
    const method = vi.spyOn(h.wasm, 'saveDocumentFromMcp');
    await expect(h.execute({ ...saveAs, documentId: 'old' })).rejects.toThrow('Document changed');
    h.isBusy.mockReturnValueOnce(true);
    await expect(h.execute(save)).rejects.toThrow('busy');
    await h.wasm.withDocumentOperation(async () => {
      await expect(h.execute(saveAs)).rejects.toThrow('busy');
    });
    expect(method).not.toHaveBeenCalled();
    expect(h.saved).not.toHaveBeenCalled();
  });

  it('forwards trusted errors only, leaving title, dirty state and events unchanged', async () => {
    const h = await setup();
    const title = document.title;
    await expect(h.execute(save)).rejects.toThrow('hop_save_as');
    h.commit.mockRejectedValueOnce('Save target already exists.');
    await expect(h.execute(saveAs)).rejects.toThrow('Save target already exists.');
    vi.spyOn(h.wasm, 'saveDocumentFromMcp').mockRejectedValueOnce(new Error(saveAs.path));
    await expect(h.execute(saveAs)).rejects.toThrow(/^Save As failed\.[^/]*$/);
    expect(document.title).toBe(title);
    expect(h.documentState.isDirty()).toBe(true);
    expect(h.wasm.hasUnsavedChanges()).toBe(true);
    expect(h.saved).not.toHaveBeenCalled();
    expect(h.commit).toHaveBeenCalledOnce();
  });

  it.each(['document-changed', 'document-mutated'])('keeps later %s edits dirty on commit', async event => {
    const h = await setup();
    h.commit.mockImplementationOnce(async () => {
      expect(h.wasm.isDocumentOperationPending).toBe(true);
      await expect(h.execute(save)).rejects.toThrow('pending');
      h.wasm.insertText(0, 0, 0, 'newer');
      h.eventBus.emit(event);
      h.isBusy.mockReturnValue(true);
      return result;
    });
    await expect(h.execute(saveAs)).resolves.toMatchObject({ dirty: true, documentId, format: 'hwpx' });
    expect(h.saved).not.toHaveBeenCalled();
    expect(h.documentState.isDirty()).toBe(true);
    expect(h.wasm.hasUnsavedChanges()).toBe(true);
    expect(document.title).toBe('• report.hwpx - HOP');
    expect(invoke.mock.calls.filter(([name]) => name === 'mark_document_dirty')).toHaveLength(2);
    h.isBusy.mockReturnValue(false);
    await expect(h.execute(save)).resolves.toMatchObject({ dirty: false });
    expect(h.saved).toHaveBeenCalledOnce();
  });
});
