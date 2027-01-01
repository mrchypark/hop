import type { DesktopSaveResult, TauriBridge } from '@/core/tauri-bridge';
import type { DocumentDirtyState, EventBus } from '@/upstream/core';
import { McpSaveError } from '../core/mcp-save';
import { McpRequestError, type SaveRequest } from './mcp-request';

interface SaveEditor {
  wasm: TauriBridge;
  eventBus: EventBus;
  documentState: DocumentDirtyState;
}

export async function saveFromMcp(
  { wasm, eventBus, documentState }: SaveEditor, request: SaveRequest,
) {
  const { documentId, requestId } = request;
  const path = request.tool === 'hop_save_as' ? request.path : null;
  // A second edit while already dirty does not emit document-dirty-changed.
  // Watch the actual mutations until the bridge has applied the native commit.
  let edited = false;
  const onEdit = () => {
    if (wasm.currentDocumentId === documentId) edited = true;
  };
  const offChanged = eventBus.on('document-changed', onEdit);
  const offMutated = eventBus.on('document-mutated', onEdit);
  let saved: DesktopSaveResult;
  try {
    saved = await wasm.saveDocumentFromMcp(path, requestId);
  } catch (cause) {
    if (cause instanceof McpSaveError) throw new McpRequestError(cause.message);
    throw new McpRequestError(path === null
      ? 'Save failed. Check the document or use hop_save_as with a new path.'
      : 'Save As failed. Check write permissions and choose a new .hwp or .hwpx path.');
  } finally {
    offChanged();
    offMutated();
  }

  if (saved.docId !== documentId || wasm.currentDocumentId !== documentId) {
    throw new McpRequestError('Document changed during save. Check the document before retrying.');
  }
  if (edited || saved.dirty) {
    documentState.markDirty('edit-during-save');
    if (!wasm.hasUnsavedChanges()) wasm.markDocumentDirty();
  } else {
    // Same clean/status transition as GUI Save; only format leaves the editor.
    eventBus.emit('desktop-document-saved', saved);
  }
  return saved.format;
}
