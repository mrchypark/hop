import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import init from '../../vendor/rhwp-core/rhwp.js';
import { CommandHistory } from '@upstream/engine/history';
import { SnapshotCommand } from '@upstream/engine/command';
import { DocumentDirtyState, EventBus, type DocumentPosition } from '../upstream/core';
import type { InputHandler } from '../upstream/editor';
import { TauriBridge } from '../core/tauri-bridge';
import { createMcpEditor } from './mcp-editor';
import type { OperationCall } from './mcp-request';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ setTitle: async () => {} }) }));
vi.mock('@tauri-apps/plugin-fs', () => ({}));
vi.mock('@/upstream/ui', () => ({}));

const { readFileSync } = await vi.importActual<{ readFileSync: (path: URL) => Uint8Array }>('node:fs');
const documentId = 'live';
const read = { tool: 'hop_read_text', documentId, section: 0, startParagraph: 0, paragraphCount: 20 } as const;
const insert = { tool: 'hop_insert_text', documentId, text: '한글' } as const;
const start = { sectionIndex: 0, paragraphIndex: 0, charOffset: 0 };

beforeAll(async () => {
  await init({ module_or_path: readFileSync(new URL('../../vendor/rhwp-core/rhwp_bg.wasm', import.meta.url)) });
});
beforeEach(() => {
  vi.stubGlobal('document', { title: '' });
  invoke.mockImplementation(async (command: string) => {
    if (command === 'create_document') return {
      docId: documentId, fileName: 'Untitled', format: 'hwp', dirty: false, revision: 0,
    };
    if (command === 'mark_document_dirty' || command === 'close_document') return;
    throw new Error('Unexpected native call');
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

// Keep the real WASM document, native session adapter, snapshot and history;
// stand in only for the DOM input/canvas layer and native IPC.
function harness() {
  const wasm = new TauriBridge();
  const bus = new EventBus();
  const documentState = new DocumentDirtyState(bus);
  const history = new CommandHistory();
  let caret: DocumentPosition = start;
  const changed = () => bus.emit('document-mutated');
  const historyRefresh = vi.fn(() => {
    queueMicrotask(() => bus.emit('document-layout-refreshed', { source: 'mutation' }));
  });
  bus.on('document-mutated', () => documentState.markDirty());
  bus.on('document-dirty-changed', () => { if (documentState.isDirty()) wasm.markDocumentDirty(); });
  const input = {
    isActive: () => true, isFormMode: () => false, isInSeparateCaretSpace: () => false,
    isInTable: () => false, isInCellSelectionMode: () => false, isInPictureObjectSelection: () => false,
    isInTableObjectSelection: () => false, hasSelection: () => false, isInField: () => false,
    hasDeferredPaginationPending: () => false,
    getCursorPosition: () => caret,
    canUndo: () => history.canUndo(),
    canRedo: () => history.canRedo(),
    performUndo: () => { caret = history.undo(wasm)!; changed(); historyRefresh(); },
    performRedo: () => { caret = history.redo(wasm)!; changed(); historyRefresh(); },
    executeDocumentAgentOperation: async (
      desc: Parameters<InputHandler['executeDocumentAgentOperation']>[0], render: () => Promise<void>,
    ) => {
      const command = new SnapshotCommand(desc.operationType, caret, caret, desc.operation);
      caret = history.execute(command, wasm);
      try {
        await render();
      } catch (error) {
        caret = history.rollbackUncommittedSnapshot(command.type, wasm)!;
        throw error;
      }
      changed();
    },
  };
  const createNewDocument = vi.fn(async () => {
    await wasm.createNewDocumentAsync();
    return wasm.currentDocumentId;
  });
  const isBusy = vi.fn(() => false);
  const isHome = vi.fn(() => !wasm.pageCount);
  const render = vi.fn(async () => {});
  const execute = createMcpEditor({
    wasm, input: input as InputHandler, eventBus: bus, documentState, createNewDocument, render, isBusy, isHome,
    initializeImport: vi.fn(),
  });
  return { execute, wasm, input, isBusy, isHome, documentState, createNewDocument, render, bus, historyRefresh,
    move: (offset: number) => { caret = { ...start, charOffset: offset }; } };
}

describe('MCP live editor', () => {
  it('creates only on an empty home screen and returns ready document metadata', async () => {
    const h = harness();
    await expect(h.execute({ tool: 'hop_get_document' })).rejects.toThrow('No open document');
    const created = await h.execute({ tool: 'hop_new_document' });
    expect(created).toEqual({ documentId, pageCount: 1, sectionCount: 1, dirty: false, canUndo: false, canRedo: false });
    expect(await h.execute({ tool: 'hop_get_document' })).toEqual(created);
    await expect(h.execute({ tool: 'hop_new_document' })).rejects.toThrow('empty home');
    await h.execute(insert);
    await expect(h.execute({ tool: 'hop_new_document' })).rejects.toThrow('empty home');
    expect(h.createNewDocument).toHaveBeenCalledOnce();
    expect(await h.execute(read)).toMatchObject({ paragraphs: [{ index: 0, text: '한글' }] });
  });

  it('reads live edits and inserts multiline Unicode at the caret as one native-dirty history step', async () => {
    const h = harness();
    await h.execute({ tool: 'hop_new_document' });
    h.wasm.insertText(0, 0, 0, '前後');
    h.move(1);
    expect(await h.execute(read)).toMatchObject({ paragraphs: [{ index: 0, text: '前後' }] });
    const inserted = await h.execute({ ...insert, text: '한😀\r\n\nمرحبا🌍' });
    expect(inserted).toMatchObject({ dirty: true, canUndo: true, canRedo: false });
    expect(h.input.getCursorPosition()).toEqual({ ...start, paragraphIndex: 2, charOffset: 6 });
    expect(h.render).toHaveBeenCalledOnce();
    expect(h.wasm.hasUnsavedChanges()).toBe(true);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('mark_document_dirty', { docId: documentId }));
    const after = await h.execute(read);
    expect(after).toMatchObject({ totalParagraphs: 3, nextParagraph: null, paragraphs: [
      { index: 0, text: '前한😀' }, { index: 1, text: '' }, { index: 2, text: 'مرحبا🌍後' },
    ] });
    expect(await h.execute({ ...read, startParagraph: 1, paragraphCount: 1 }))
      .toMatchObject({ paragraphs: [{ index: 1, text: '' }], nextParagraph: 2 });
    expect(await h.execute({ tool: 'hop_undo', documentId })).toMatchObject({ canUndo: false, canRedo: true });
    expect(await h.execute(read)).toMatchObject({ paragraphs: [{ index: 0, text: '前後' }] });
    expect(await h.execute({ tool: 'hop_redo', documentId })).toEqual(inserted);
    expect(await h.execute(read)).toEqual(after);
  });

  it('rejects stale targets and detached native sessions before reading or mutating', async () => {
    const h = harness();
    await h.execute({ tool: 'hop_new_document' });
    await expect(h.execute({ ...read, documentId: 'old' })).rejects.toThrow('changed');
    await expect(h.execute({ ...insert, documentId: 'old' })).rejects.toThrow('changed');
    await expect(h.execute({ tool: 'hop_undo', documentId })).rejects.toThrow('history');
    h.wasm.createNewDocument();
    await expect(h.execute(read)).rejects.toThrow('No open document');
    expect(h.render).not.toHaveBeenCalled();
  });

  it('does not create over dirty, busy or non-home states', async () => {
    const h = harness();
    h.isBusy.mockReturnValueOnce(true);
    await expect(h.execute({ tool: 'hop_new_document' })).rejects.toThrow('busy');
    h.isHome.mockReturnValueOnce(false);
    await expect(h.execute({ tool: 'hop_new_document' })).rejects.toThrow('empty home');
    h.documentState.markDirty();
    await expect(h.execute({ tool: 'hop_new_document' })).rejects.toThrow('empty home');
    expect(h.createNewDocument).not.toHaveBeenCalled();
  });

  it('excludes native and MCP operations until the editor render commits', async () => {
    const h = harness();
    await h.execute({ tool: 'hop_new_document' });
    await h.wasm.withDocumentOperation(async () => {
      await expect(h.execute(insert)).rejects.toThrow('busy');
    });
    let finish!: () => void;
    h.render.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const pending = h.execute(insert);
    await expect(h.execute(read)).rejects.toThrow('pending');
    expect(await h.wasm.confirmWindowClose()).toBe(false);
    expect(h.wasm.hasUnsavedChanges()).toBe(false);
    finish();
    await expect(pending).resolves.toMatchObject({ dirty: true });
  });

  it('restores the unmodified snapshot when a render fails', async () => {
    const h = harness();
    await h.execute({ tool: 'hop_new_document' });
    h.render.mockRejectedValueOnce(Object.assign(new Error(), { code: 'RENDER_FAILED', recovered: true }));
    await expect(h.execute(insert)).rejects.toThrow('rolled back');
    expect(await h.execute(read)).toMatchObject({ paragraphs: [{ index: 0, text: '' }] });
    expect(h.input.canUndo()).toBe(false);
    expect(h.wasm.hasUnsavedChanges()).toBe(false);
  });

  it('rejects silent history failures and awaits only the existing mutation repaint', async () => {
    const h = harness();
    await h.execute({ tool: 'hop_new_document' });
    await h.execute(insert);
    vi.spyOn(h.input, 'performUndo').mockImplementationOnce(() => {});
    await expect(h.execute({ tool: 'hop_undo', documentId })).rejects.toThrow('did not change');
    h.historyRefresh.mockImplementationOnce(() => {});
    const pending = h.execute({ tool: 'hop_undo', documentId });
    h.bus.emit('document-layout-refreshed', { source: 'canvas-metrics' });
    await expect(h.execute(read)).rejects.toThrow('pending');
    expect(h.wasm.isDocumentOperationPending).toBe(true);
    h.bus.emit('document-layout-refreshed', { source: 'mutation' });
    await expect(pending).resolves.toMatchObject({ canRedo: true });
    vi.spyOn(h.input, 'performRedo').mockImplementationOnce(() => {});
    await expect(h.execute({ tool: 'hop_redo', documentId })).rejects.toThrow('did not change');
    await expect(h.execute({ tool: 'hop_redo', documentId })).resolves.toMatchObject({ canUndo: true });
    expect(h.render).toHaveBeenCalledOnce();
  });

  it('releases the native lock after a missing history repaint without repeating the edit', async () => {
    const h = harness();
    await h.execute({ tool: 'hop_new_document' });
    await h.execute(insert);
    vi.useFakeTimers();
    h.historyRefresh.mockImplementationOnce(() => {});
    const pending = h.execute({ tool: 'hop_undo', documentId });
    vi.advanceTimersByTime(7000);
    await expect(pending).rejects.toThrow('History applied but repaint not confirmed');
    expect(h.wasm.isDocumentOperationPending).toBe(false);
    expect(h.historyRefresh).toHaveBeenCalledOnce();
    expect(await h.execute(read)).toMatchObject({ paragraphs: [{ index: 0, text: '' }] });
  });

  it('rejects invalid ranges, excessive lines and logical control offsets', async () => {
    const h = harness();
    await h.execute({ tool: 'hop_new_document' });
    await expect(h.execute({ ...read, section: 1 })).rejects.toThrow('Invalid section');
    await expect(h.execute({ ...read, startParagraph: 2 })).rejects.toThrow('Invalid start paragraph');
    await expect(h.execute({ ...insert, text: '\n'.repeat(100) })).rejects.toThrow('100 paragraphs');
    vi.spyOn(h.wasm, 'getLogicalLength').mockReturnValueOnce(1);
    await expect(h.execute(insert)).rejects.toThrow('embedded controls');
    expect(h.render).not.toHaveBeenCalled();
  });

  it.each(['isFormMode', 'isInSeparateCaretSpace', 'isInTable', 'isInCellSelectionMode', 'isInField',
    'isInPictureObjectSelection', 'isInTableObjectSelection', 'hasSelection', 'hasDeferredPaginationPending'] as const)
  ('refuses unsafe editor state %s', async state => {
    const h = harness();
    await h.execute({ tool: 'hop_new_document' });
    vi.spyOn(h.input, state).mockReturnValue(true);
    await expect(h.execute(insert)).rejects.toThrow();
    expect(h.render).not.toHaveBeenCalled();
  });
});

const body = { section_idx: 0, para_idx: 0 };
const append: OperationCall = { operation: 'insertText', params: { ...body, char_offset: 0, text: '한😀' } };
const length: OperationCall = { operation: 'getParagraphLength', params: body };
const noMatch = {
  operation: 'replaceAll', params: { query: 'absent', new_text: 'replacement', case_sensitive: true },
};
const zeroMatches = { ok: true, count: 0 };

describe('MCP edits that leave the document unchanged', () => {
  it('returns zero matches without a dirty notification, history entry or render', async () => {
    const h = harness();
    const before = await h.execute({ tool: 'hop_new_document' });
    const changed = vi.fn();
    h.bus.on('document-mutated', changed);
    expect(await h.execute({ tool: 'hop_edit', documentId, ...noMatch }))
      .toEqual({ ...before, result: zeroMatches });
    expect(changed).not.toHaveBeenCalled();
    expect(h.render).not.toHaveBeenCalled();
    expect(h.wasm.hasUnsavedChanges()).toBe(false);
  });

  it('preserves redo across an all-no-op batch but commits a mixed batch once', async () => {
    const h = harness();
    await h.execute({ tool: 'hop_new_document' });
    await h.execute(insert);
    const undone = await h.execute({ tool: 'hop_undo', documentId });
    h.render.mockClear();
    expect(await h.execute({ tool: 'hop_batch', documentId, operations: [noMatch, noMatch] }))
      .toEqual({ ...undone, results: [zeroMatches, zeroMatches] });
    expect(h.render).not.toHaveBeenCalled();
    await h.execute({ tool: 'hop_redo', documentId });
    const replace = { ...noMatch, params: { ...noMatch.params, query: insert.text } };
    expect(await h.execute({ tool: 'hop_batch', documentId, operations: [noMatch, replace, noMatch] }))
      .toMatchObject({ results: [zeroMatches, { count: 1 }, zeroMatches], canUndo: true });
    expect(h.render).toHaveBeenCalledOnce();
    expect(await h.execute(read)).toMatchObject({ paragraphs: [{ text: 'replacement' }] });
    await h.execute({ tool: 'hop_undo', documentId });
    expect(await h.execute(read)).toMatchObject({ paragraphs: [{ text: insert.text }] });
  });

  it('returns template preview results without committing, but records actual fills', async () => {
    const h = harness();
    await h.execute({ tool: 'hop_new_document' });
    // Use a plain paragraph after the section definition.
    await h.execute({ ...insert, text: '\nabc' });
    const operation = { action: 'fill_template', request: {
      scope: { sectionIndex: 0, start: 1, end: 2 },
      bindings: [{ key: 'v', target: {
        kind: 'textRange', path: [{ kind: 'paragraph', index: 0 }], start: 0, end: 3,
      } }],
      record: { v: 'xyz' },
    } };
    const apply = (dryRun: boolean) => h.execute({
      tool: 'hop_edit', documentId, operation: 'applyTemplateOperation',
      params: { options_json: JSON.stringify({ operation, dryRun }) },
    });
    h.render.mockClear();
    expect(await apply(true)).toMatchObject({ result: { dryRun: true, workload: { targets: 1 } } });
    expect(h.render).not.toHaveBeenCalled();
    expect(await h.execute(read)).toMatchObject({ paragraphs: [{ text: '' }, { text: 'abc' }] });
    expect(await apply(false)).toMatchObject({ result: { dryRun: false } });
    expect(h.render).toHaveBeenCalledOnce();
    expect(await h.execute(read)).toMatchObject({ paragraphs: [{ text: '' }, { text: 'xyz' }] });
    await h.execute({ tool: 'hop_undo', documentId });
    expect(await h.execute({ tool: 'hop_undo', documentId })).toMatchObject({ canUndo: false });
  });

  it('evaluates positional and options formulas without committing until writeback', async () => {
    const h = harness();
    await h.execute({ tool: 'hop_new_document' });
    const table = h.wasm.createTable(0, 0, 0, 1, 1);
    const formula = '=2+3';
    const params = {
      section_idx: 0, parent_para_idx: table.paraIdx, control_idx: table.controlIdx,
      target_row: 0, target_col: 0, formula, write_result: false,
    };
    const options = {
      sectionIdx: 0, parentParaIdx: table.paraIdx, controlIdx: table.controlIdx, targetRow: 0, targetCol: 0, formula,
    };
    const ex = (options_json: unknown) => ({ operation: 'evaluateTableFormulaEx', params: { options_json } });
    const result = { ok: true, formula, result: 5 };
    expect(await h.execute({ tool: 'hop_batch', documentId, operations: [
      { operation: 'evaluateTableFormula', params }, ex(options), ex(JSON.stringify({ ...options, writeResult: false })),
    ] })).toMatchObject({ results: [result, result, result], dirty: false, canUndo: false });
    expect(h.render).not.toHaveBeenCalled();
    for (const call of [
      { operation: 'evaluateTableFormula', params: { ...params, write_result: true } },
      ex({ ...options, writeResult: true }),
    ]) {
      expect(await h.execute({ tool: 'hop_edit', documentId, ...call }))
        .toMatchObject({ result, dirty: true, canUndo: true });
      expect(h.wasm.borrowDocumentHandle()!.getTextInCell(0, table.paraIdx, table.controlIdx, 0, 0, 0, 1)).toBe('5');
      await h.execute({ tool: 'hop_undo', documentId });
    }
  });

  it('propagates a failed step or snapshot restore instead of reporting a successful no-op', async () => {
    const h = harness();
    await h.execute({ tool: 'hop_new_document' });
    const invalid = { ...append, params: { ...append.params, section_idx: 500 } };
    await expect(h.execute({ tool: 'hop_batch', documentId, operations: [noMatch, invalid] }))
      .rejects.toThrow('Edit 2');
    await expect(h.execute({ tool: 'hop_edit', documentId, operation: 'applyTemplateOperation',
      params: { options_json: { dryRun: true, operation: {} } } })).rejects.toThrow('Edit 1');
    vi.spyOn(h.wasm, 'restoreSnapshot').mockImplementationOnce(() => { throw new Error('restore failed'); });
    await expect(h.execute({ tool: 'hop_edit', documentId, ...noMatch })).rejects.toBeInstanceOf(AggregateError);
    expect(h.input.canUndo()).toBe(false);
    expect(h.render).not.toHaveBeenCalled();
  });
});

describe('MCP operation catalog and live dispatch', () => {
  it('lists filtered operations on Home, without a document or editor focus', async () => {
    const h = harness();
    expect(await h.execute({ tool: 'hop_list_operations', filter: 'GETPARAGRAPHLENGTH', offset: 0, limit: 1 }))
      .toMatchObject({ operations: [{ name: length.operation, mode: 'query' }] });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('runs explicit edits without focus and clamps the caret after a deletion', async () => {
    const h = harness();
    await h.execute({ tool: 'hop_new_document' });
    vi.spyOn(h.input, 'isActive').mockReturnValue(false);
    expect(await h.execute({ tool: 'hop_query', documentId, ...length }))
      .toMatchObject({ result: 0, canUndo: false, dirty: false });
    expect(await h.execute({ tool: 'hop_edit', documentId, ...append }))
      .toMatchObject({ dirty: true, canUndo: true });
    expect(await h.execute({ tool: 'hop_query', documentId, ...length })).toMatchObject({ result: 2 });
    h.move(2);
    await h.execute({ tool: 'hop_edit', documentId, operation: 'deleteText',
      params: { ...body, char_offset: 0, count: 1 } });
    expect(h.input.getCursorPosition().charOffset).toBe(1);
    expect(h.render).toHaveBeenCalledTimes(2);
    await h.execute({ tool: 'hop_undo', documentId });
    expect(h.input.getCursorPosition().charOffset).toBe(2);
  });

  it('applies dependent edits in order with a single repaint and undo/redo step', async () => {
    const h = harness();
    await h.execute({ tool: 'hop_new_document' });
    const split = { operation: 'splitParagraph', params: { ...body, char_offset: 1 } };
    const result = await h.execute({ tool: 'hop_batch', documentId, operations: [append, split] });
    expect(result).toMatchObject({ results: [expect.anything(), expect.anything()], canUndo: true });
    expect(await h.execute(read)).toMatchObject({ paragraphs: [{ text: '한' }, { text: '😀' }] });
    expect(h.render).toHaveBeenCalledOnce();
    expect(await h.execute({ tool: 'hop_undo', documentId })).toMatchObject({ canUndo: false, canRedo: true });
    expect(await h.execute(read)).toMatchObject({ paragraphs: [{ text: '' }] });
    await h.execute({ tool: 'hop_redo', documentId });
    expect(await h.execute(read)).toMatchObject({ paragraphs: [{ text: '한' }, { text: '😀' }] });
  });

  it('rolls back a runtime failure in the second operation and rejects wrong mode and stale targets', async () => {
    const h = harness();
    await h.execute({ tool: 'hop_new_document' });
    const invalid = { ...append, params: { ...append.params, section_idx: 500 } };
    const snapshot = vi.spyOn(h.wasm, 'restoreSnapshot');
    await expect(h.execute({ tool: 'hop_batch', documentId, operations: [append, invalid] })).rejects.toThrow('Edit 2');
    expect(snapshot).toHaveBeenCalledOnce();
    await expect(h.execute({ tool: 'hop_batch', documentId, operations: [append, length] })).rejects.toThrow();
    await expect(h.execute({ tool: 'hop_query', documentId, ...append })).rejects.toThrow();
    await expect(h.execute({ tool: 'hop_edit', documentId: 'other', ...append })).rejects.toThrow('changed');
    expect(await h.execute(read)).toMatchObject({ paragraphs: [{ text: '' }] });
    expect(h.input.canUndo()).toBe(false);
    expect(h.wasm.hasUnsavedChanges()).toBe(false);
    expect(h.render).not.toHaveBeenCalled();
  });

  it('rolls back a catalog edit when its repaint fails', async () => {
    const h = harness();
    await h.execute({ tool: 'hop_new_document' });
    h.render.mockRejectedValueOnce(Object.assign(new Error(), { code: 'RENDER_FAILED', recovered: true }));
    await expect(h.execute({ tool: 'hop_edit', documentId, ...append })).rejects.toThrow('rolled back');
    expect(await h.execute({ tool: 'hop_query', documentId, ...length })).toMatchObject({ result: 0, dirty: false });
  });
});
