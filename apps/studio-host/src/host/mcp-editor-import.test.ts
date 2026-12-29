import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import init, { HwpDocument } from '../../vendor/rhwp-core/rhwp.js';
import { DocumentDirtyState, EventBus, WasmBridge } from '../upstream/core';
import type { InputHandler } from '../upstream/editor';
import { TauriBridge } from '../core/tauri-bridge';
import { createMcpEditor } from './mcp-editor';

const invoke = vi.hoisted(() => vi.fn());
const passwordPrompt = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ setTitle: async () => {} }) }));
vi.mock('@tauri-apps/plugin-fs', () => ({}));
vi.mock('@/upstream/ui', () => ({ showHwpPasswordDialog: passwordPrompt }));

const { readFileSync } = await vi.importActual<{ readFileSync: (path: URL) => Uint8Array }>('node:fs');
const documentId = 'imported';
const read = { tool: 'hop_read_text', documentId, section: 0, startParagraph: 0, paragraphCount: 20 } as const;
const request = { tool: 'hop_import_document', format: 'hwp', data: '' } as const;
let hwp: string;
let hwpx: string;

function encode(bytes: Uint8Array) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

beforeAll(async () => {
  await init({ module_or_path: readFileSync(new URL('../../vendor/rhwp-core/rhwp_bg.wasm', import.meta.url)) });
  const source = new WasmBridge();
  source.createNewDocument();
  source.insertText(0, 0, 0, '가져오기');
  hwp = encode(source.exportHwp());
  hwpx = encode(source.exportHwpx());
  source.releaseDocument();
});

beforeEach(() => {
  vi.stubGlobal('document', { title: '' });
  invoke.mockImplementation(async (command: string) => {
    if (command === 'create_document') return {
      docId: documentId, fileName: 'Untitled.hwp', format: 'hwp', dirty: false, revision: 1,
    };
    if (command === 'mark_document_dirty' || command === 'close_document') return;
    throw new Error('Unexpected native call');
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

function emptyEditor() {
  const wasm = new TauriBridge();
  const eventBus = new EventBus();
  const documentState = new DocumentDirtyState(eventBus);
  eventBus.on('document-dirty-changed', () => { if (documentState.isDirty()) wasm.markDocumentDirty(); });
  const initializeImport = vi.fn(async () => {
    expect(wasm.isDocumentOperationPending).toBe(true);
    expect(wasm.hasUnsavedChanges()).toBe(false);
    expect(wasm.currentDocumentId).toBe(documentId);
  });
  const input = {
    canUndo: () => false, canRedo: () => false, hasDeferredPaginationPending: () => false,
  } as InputHandler;
  const isHome = vi.fn(() => !wasm.pageCount);
  const execute = createMcpEditor({
    wasm, eventBus, input, documentState, initializeImport, createNewDocument: vi.fn(),
    isHome, isBusy: () => false, render: vi.fn(),
  });
  return { wasm, execute, initializeImport, isHome, documentState };
}

describe('pathless MCP imports', () => {
  it.each(['hwp', 'hwpx'] as const)('imports real %s bytes as a dirty untitled session', async format => {
    const h = emptyEditor();
    const data = format === 'hwp' ? hwp : hwpx;
    expect(await h.execute({ ...request, format, data })).toMatchObject({
      documentId, dirty: true, canUndo: false, canRedo: false, sectionCount: 1,
    });
    expect(h.wasm.getSourceFormat()).toBe(format);
    expect(h.initializeImport).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('mark_document_dirty', { docId: documentId }));
    expect(invoke.mock.calls).toEqual([['create_document', {}], ['mark_document_dirty', { docId: documentId }]]);
    expect(await h.execute(read)).toMatchObject({ paragraphs: [{ text: '가져오기' }] });
    await expect(h.execute({ ...request, data })).rejects.toThrow('empty home');
    expect(passwordPrompt).not.toHaveBeenCalled();
  });

  it('rejects invalid encoding, oversized data, malformed documents and dirty Home', async () => {
    const h = emptyEditor();
    for (const data of ['', '!', 'AB==', 'AQ== ']) {
      await expect(h.execute({ ...request, data })).rejects.toThrow('base64');
    }
    await expect(h.execute({ ...request, data: 'A'.repeat(11184812) })).rejects.toThrow('8 MiB');
    await expect(h.execute({ ...request, data: btoa('not a document') })).rejects.toThrow('Import failed');
    expect(h.wasm.currentDocumentId).toBeNull();
    expect(h.wasm.pageCount).toBe(0);
    expect(passwordPrompt).not.toHaveBeenCalled();
    h.documentState.markDirty();
    await expect(h.execute({ ...request, data: hwp })).rejects.toThrow('empty home');
    expect(h.initializeImport).not.toHaveBeenCalled();
  });

  it('cleans up failed initialization and wrong formats and allows a fresh attempt', async () => {
    const h = emptyEditor();
    await expect(h.execute({ ...request, data: hwpx })).rejects.toThrow('Import failed');
    expect(h.initializeImport).not.toHaveBeenCalled();
    h.initializeImport.mockRejectedValueOnce(new Error('confidential data'));
    await expect(h.execute({ ...request, data: hwp })).rejects.toThrow(/^Import failed\. Check the format/);
    expect(h.wasm.currentDocumentId).toBeNull();
    expect(h.wasm.pageCount).toBe(0);
    expect(h.wasm.isDocumentOperationPending).toBe(false);
    expect(invoke).toHaveBeenCalledWith('close_document', { docId: documentId });
    expect(h.documentState.isDirty()).toBe(false);
    expect(await h.execute({ ...request, data: hwp })).toMatchObject({ dirty: true });
  });

  it('never enters the interactive password flow or forwards a protected document error', async () => {
    const h = emptyEditor();
    vi.spyOn(WasmBridge.prototype, 'loadDocument').mockImplementationOnce(() => {
      throw new Error('비밀번호가 필요한 암호 문서: confidential data');
    });
    await expect(h.execute({ ...request, data: hwp })).rejects.toThrow(/^Import failed\. Check the format/);
    expect(passwordPrompt).not.toHaveBeenCalled();
    expect(h.initializeImport).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith('close_document', { docId: documentId });
  });

  it('prevents upstream development sidecar fetches before loading the document', async () => {
    const h = emptyEditor();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    vi.spyOn(HwpDocument.prototype, 'getExternalImageBasenames').mockReturnValueOnce('["sidecar.png"]');
    await expect(h.execute({ ...request, data: hwp })).rejects.toThrow('Import failed');
    expect(fetch).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('round-trips live edits through an export query and import into another empty editor', async () => {
    const h = emptyEditor();
    await h.execute({ ...request, data: hwp });
    const table = h.wasm.createTable(0, 0, 0, 2, 3);
    const exported = await h.execute({ tool: 'hop_query', documentId, operation: 'exportHwp', params: {} }) as {
      result: string;
    };
    const copy = emptyEditor();
    await copy.execute({ ...request, data: exported.result });
    expect(await copy.execute({ tool: 'hop_query', documentId, operation: 'getTableDimensions',
      params: { section_idx: 0, parent_para_idx: table.paraIdx, control_idx: table.controlIdx },
    })).toMatchObject({ result: { rowCount: 2, colCount: 3 }, dirty: true });
  });
});
