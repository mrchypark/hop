import type { DesktopLoadPayload, TauriBridge } from '@/core/tauri-bridge';
import type { DocumentDirtyState, DocumentPosition, EventBus, WasmBridge } from '@/upstream/core';
import type { InputHandler } from '@/upstream/editor';
import { listOperations } from './mcp-catalog';
import { prepareOperation } from './mcp-operation';
import { saveFromMcp } from './mcp-save';
import { type EditorRequest, McpRequestError, type OperationCall } from './mcp-request';

interface Editor {
  wasm: TauriBridge;
  input: InputHandler;
  eventBus: EventBus;
  documentState: DocumentDirtyState;
  createNewDocument(): Promise<string | null>;
  initializeImport(payload: DesktopLoadPayload): Promise<void>;
  render(): Promise<void>;
  isHome(): boolean;
  isBusy(): boolean;
}

function requireReady(editor: Editor) {
  if (editor.isBusy() || editor.wasm.isDocumentOperationPending || editor.input.hasDeferredPaginationPending()) {
    throw new McpRequestError('Editor is busy.');
  }
}

function describe(editor: Editor, expectedId?: string) {
  requireReady(editor);
  return documentMetadata(editor, expectedId);
}

function documentMetadata(editor: Editor, expectedId?: string) {
  const { wasm, input, documentState } = editor;
  const documentId = wasm.currentDocumentId;
  if (!documentId || editor.isHome()) throw new McpRequestError('No open document.');
  if (expectedId && documentId !== expectedId) throw new McpRequestError('Document changed.');
  return {
    documentId,
    pageCount: wasm.pageCount,
    sectionCount: wasm.getSectionCount(),
    dirty: documentState.isDirty() || wasm.hasUnsavedChanges(),
    canUndo: input.canUndo(),
    canRedo: input.canRedo(),
  };
}

function readText(wasm: WasmBridge, request: Extract<EditorRequest, { tool: 'hop_read_text' }>) {
  const { documentId, section, startParagraph, paragraphCount } = request;
  if (section >= wasm.getSectionCount()) throw new McpRequestError('Invalid section.');
  const totalParagraphs = wasm.getParagraphCount(section);
  if (startParagraph > totalParagraphs) throw new McpRequestError('Invalid start paragraph.');
  const paragraphs = [];
  let remaining = 64 * 1024;
  const end = Math.min(totalParagraphs, startParagraph + paragraphCount);
  for (let index = startParagraph; index < end; index++) {
    const length = wasm.getParagraphLength(section, index);
    if (length > remaining) {
      if (paragraphs.length) break;
      throw new McpRequestError('Paragraph exceeds the read limit.');
    }
    const text = length ? wasm.getTextRange(section, index, 0, length) : '';
    paragraphs.push({ index, text });
    remaining -= length;
  }
  const next = startParagraph + paragraphs.length;
  return { documentId, section, totalParagraphs, paragraphs, nextParagraph: next < totalParagraphs ? next : null };
}

// Body offsets count Unicode scalars, not JS UTF-16 units. The surrounding
// snapshot restores the whole edit if even one paragraph fails.
function insert(wasm: WasmBridge, position: DocumentPosition, lines: string[]): DocumentPosition {
  const { sectionIndex } = position;
  let { paragraphIndex, charOffset } = position;
  for (const [index, line] of lines.entries()) {
    if (index) {
      const split = JSON.parse(wasm.splitParagraph(sectionIndex, paragraphIndex, charOffset));
      if (!split.ok || split.paraIdx !== paragraphIndex + 1) throw new Error('Split failed');
      paragraphIndex = split.paraIdx;
      charOffset = 0;
    }
    if (line) {
      if (!wasm.replaceText(sectionIndex, paragraphIndex, charOffset, 0, line).ok) {
        throw new Error('Insert failed');
      }
      charOffset += [...line].length;
    }
  }
  return { sectionIndex, paragraphIndex, charOffset };
}

// performUndo/Redo return void, even on some failures. Only accept a mutation
// emitted by this invocation, then await CanvasView's own asynchronous refresh.
// Starting a second render would supersede its renderer selection.
async function applyHistory(eventBus: EventBus, perform: () => void): Promise<void> {
  let mutated = false;
  let finish!: (ok: boolean) => void;
  const painted = new Promise<boolean>(resolve => { finish = resolve; });
  const offMutation = eventBus.on('document-mutated', () => { mutated = true; });
  const offLayout = eventBus.on('document-layout-refreshed', info => {
    if (mutated && info && typeof info === 'object' && 'source' in info && info.source === 'mutation') {
      finish(true);
    }
  });
  // Release the native transaction lock even if a superseded render never reports back.
  const timer = setTimeout(() => finish(false), 7000);
  try {
    perform();
    if (!mutated) throw new McpRequestError('History operation did not change the document.');
    if (!await painted) {
      throw new McpRequestError('History applied but repaint not confirmed. Check the document before retrying.');
    }
  } finally {
    clearTimeout(timer);
    offMutation();
    offLayout();
  }
}

function requireBodyContext(input: InputHandler) {
  if (input.isFormMode() || input.isInSeparateCaretSpace()
    || input.isInTable() || input.isInCellSelectionMode() || input.isInPictureObjectSelection()
    || input.isInTableObjectSelection() || input.hasSelection()) {
    throw new McpRequestError('Place a single caret in the document body first.');
  }
}

function clampCaret(wasm: WasmBridge, position: DocumentPosition): DocumentPosition {
  const clamp = (value: number, max: number) => {
    if (max < 0) throw new McpRequestError('Edit would leave no body caret position.');
    return Number.isSafeInteger(value) ? Math.max(0, Math.min(value, max)) : 0;
  };
  const sectionIndex = clamp(position.sectionIndex, wasm.getSectionCount() - 1);
  const paragraphIndex = clamp(position.paragraphIndex, wasm.getParagraphCount(sectionIndex) - 1);
  const charOffset = clamp(position.charOffset, wasm.getLogicalLength(sectionIndex, paragraphIndex));
  return { sectionIndex, paragraphIndex, charOffset };
}

function atStep<T>(index: number, run: () => T): T {
  try {
    return run();
  } catch (cause) {
    const detail = cause instanceof McpRequestError ? cause.message : 'Operation failed.';
    throw new McpRequestError(`Edit ${index + 1}: ${detail}`);
  }
}

async function snapshot(editor: Editor, operationType: string, operation: (doc: WasmBridge) => DocumentPosition) {
  try {
    await editor.wasm.withDocumentOperation(() => editor.input.executeDocumentAgentOperation({
      kind: 'snapshot', operationType, operation,
    }, editor.render));
  } catch (cause) {
    // The upstream render gate reports recovery separately from operation errors.
    if (cause instanceof Error && 'code' in cause && cause.code === 'RENDER_FAILED') {
      if ('recovered' in cause && cause.recovered) {
        throw new McpRequestError('Repaint failed. The edit was rolled back.');
      }
      editor.documentState.markDirty('mcp-render-recovery');
      throw new McpRequestError('Repaint and rollback failed. Check the document before retrying.');
    }
    throw cause;
  }
}

// Only explicit no-change contracts count. Other edits may legitimately return
// zero, null, or a report with no changed pages after mutating the document.
function isNoOp({ operation, params }: OperationCall, result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  if (operation === 'applyTemplateOperation') return 'dryRun' in result && result.dryRun === true;
  if (!('ok' in result) || result.ok !== true) return false;
  if (operation === 'replaceAll') return 'count' in result && result.count === 0;
  if (operation === 'evaluateTableFormula') return params.write_result === false;
  if (operation === 'evaluateTableFormulaEx') {
    const raw = params.options_json;
    const options: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
    // prepareOperation validates flat Ex options. The engine defaults writeResult to false.
    return options !== null && typeof options === 'object'
      && (!('writeResult' in options) || options.writeResult === false);
  }
  return false;
}

async function editOperations(editor: Editor, calls: OperationCall[]) {
  if (!calls.length || calls.length > 32) throw new McpRequestError('Expected 1 to 32 edits.');
  const { input } = editor;
  requireBodyContext(input);
  // Explicit coordinates need no DOM focus. Preserve the user's body caret,
  // clamping it after edits that remove paragraphs, sections or inline objects.
  const before = input.getCursorPosition();
  if (before.parentParaIndex !== undefined || input.isInField()) {
    throw new McpRequestError('Leave the active field or cell before editing.');
  }
  const steps = calls.map((call, i) => atStep(i, () => prepareOperation(call, 'edit')));
  const results: unknown[] = [];
  const unchanged = new Error('No document changes.');
  await snapshot(editor, 'mcpEdit', doc => {
    // Check the aggregate response *before* commit, leaving room for metadata.
    let remaining = 16 * 1024 * 1024 - 512;
    const encoder = new TextEncoder();
    for (const [index, step] of steps.entries()) {
      const value = atStep(index, () => step(doc) ?? null);
      remaining -= encoder.encode(JSON.stringify(value)).length + 1;
      if (remaining < 0) throw new McpRequestError('Edit results exceed the response limit.');
      results.push(value);
    }
    // SnapshotCommand restores before rethrowing. A normal return would commit
    // history and clear redo; a failed restore throws a different AggregateError.
    if (calls.every((call, i) => isNoOp(call, results[i]))) throw unchanged;
    return clampCaret(doc, before);
  }).catch(cause => {
    if (cause !== unchanged) throw cause;
  });
  return results;
}

async function edit(editor: Editor, request: EditorRequest) {
  const { input, wasm } = editor;
  requireBodyContext(input);
  if (request.tool === 'hop_insert_text') {
    if (!input.isActive()) throw new McpRequestError('Place a caret in the document first.');
    const position = input.getCursorPosition();
    const { sectionIndex, paragraphIndex } = position;
    // Section/page definitions exist even in a blank document. Only inline
    // controls change the mapping between logical caret and text offsets.
    const length = wasm.getParagraphLength(sectionIndex, paragraphIndex);
    if (position.parentParaIndex !== undefined || input.isInField()
      || wasm.getLogicalLength(sectionIndex, paragraphIndex) !== length
      || !Number.isInteger(position.charOffset) || position.charOffset < 0 || position.charOffset > length) {
      throw new McpRequestError('Choose a plain body paragraph without embedded controls.');
    }
    const lines = request.text.split(/\r\n?|\n/);
    if (lines.length > 100) throw new McpRequestError('Insert at most 100 paragraphs at once.');
    await snapshot(editor, 'mcpInsertText', doc => insert(doc, position, lines));
  } else if (request.tool === 'hop_undo' && input.canUndo()) {
    await wasm.withDocumentOperation(() => applyHistory(editor.eventBus, () => input.performUndo()));
  } else if (request.tool === 'hop_redo' && input.canRedo()) {
    await wasm.withDocumentOperation(() => applyHistory(editor.eventBus, () => input.performRedo()));
  } else {
    throw new McpRequestError('No matching history entry.');
  }
}

async function importDocument(editor: Editor, request: Extract<EditorRequest, { tool: 'hop_import_document' }>) {
  const maxBytes = 8 * 1024 * 1024;
  if (request.data.length > Math.ceil(maxBytes / 3) * 4) throw new McpRequestError('Document exceeds 8 MiB.');
  let binary: string;
  try {
    binary = atob(request.data);
    if (!binary || btoa(binary) !== request.data) throw new Error();
  } catch {
    throw new McpRequestError('Invalid base64 document data.');
  }
  if (binary.length > maxBytes) throw new McpRequestError('Document exceeds 8 MiB.');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  try {
    return await editor.wasm.importDocumentBytes(bytes, request.format, async payload => {
      await editor.initializeImport(payload);
      editor.documentState.markDirty('mcp-import');
    });
  } catch {
    throw new McpRequestError('Import failed. Check the format and use an unprotected, self-contained document.');
  }
}

async function execute(editor: Editor, request: EditorRequest) {
  if (request.tool === 'hop_list_operations') return listOperations(request);
  if (request.tool === 'hop_new_document' || request.tool === 'hop_import_document') {
    requireReady(editor);
    if (!editor.isHome() || editor.wasm.pageCount || editor.wasm.currentDocumentId
      || editor.documentState.isDirty() || editor.wasm.hasUnsavedChanges()) {
      throw new McpRequestError('New documents require an empty home screen.');
    }
    const id = request.tool === 'hop_import_document'
      ? await importDocument(editor, request) : await editor.createNewDocument();
    if (!id) throw new McpRequestError('Could not create a document.');
    return describe(editor, id);
  }
  if (!('documentId' in request)) return describe(editor);
  const metadata = describe(editor, request.documentId);
  if (request.tool === 'hop_save' || request.tool === 'hop_save_as') {
    const format = await saveFromMcp(editor, request.documentId, request.tool === 'hop_save_as' ? request.path : null);
    // Newer typing may have started pagination, but the commit already succeeded.
    return { ...documentMetadata(editor, request.documentId), format };
  }
  if (request.tool === 'hop_read_text') return readText(editor.wasm, request);
  if (request.tool === 'hop_query') {
    const query = prepareOperation(request, 'query');
    return { ...metadata, result: query(editor.wasm) ?? null };
  }
  if (request.tool === 'hop_edit' || request.tool === 'hop_batch') {
    const results = await editOperations(editor, request.tool === 'hop_batch' ? request.operations : [request]);
    const updated = describe(editor, request.documentId);
    return request.tool === 'hop_batch' ? { ...updated, results } : { ...updated, result: results[0] };
  }
  await edit(editor, request);
  return describe(editor, request.documentId);
}

export function createMcpEditor(editor: Editor) {
  let pending = false;
  return async (request: EditorRequest) => {
    if (pending) throw new McpRequestError('Another editor request is pending.');
    pending = true;
    try {
      return await execute(editor, request);
    } finally {
      pending = false;
    }
  };
}
