import type { WasmBridge } from '@/upstream/core';
import { isSupportedDocumentPath } from './document-files';

/** Only fixed messages from this boundary may be surfaced to an MCP client. */
export class McpSaveError extends Error {}

// Only the fixed IPC errors in commands.rs and state/mcp_save.rs are public.
const saveErrors = new Set([
  'MCP is disabled.',
  'No tracked file. Use hop_save_as.',
  'Invalid save path.',
  'Save target already exists.',
  'Source file changed, missing or unsafe.',
  'Invalid document export.',
  'Document not found.',
  'Document revision changed.',
]);

export function nativeSaveError(error: unknown): McpSaveError {
  return new McpSaveError(typeof error === 'string' && saveErrors.has(error)
    ? error : 'Could not save document.');
}

export function mcpSaveFormat(path: string | null): 'hwp' | 'hwpx' {
  if (path === null) throw new McpSaveError('No tracked file. Use hop_save_as.');
  // Rust checks the platform-specific path, session, target and overwrite rules.
  if (!isSupportedDocumentPath(path) || path.includes('\0') || !/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(path)) {
    throw new McpSaveError('Expected an absolute .hwp or .hwpx file path.');
  }
  return path.toLowerCase().endsWith('.hwpx') ? 'hwpx' : 'hwp';
}

export function mcpSaveData(wasm: WasmBridge, format: 'hwp' | 'hwpx'): string {
  let artifact;
  try {
    // Use the bridge hook for the current caret, and the report belonging to these exact bytes.
    artifact = format === 'hwpx' ? wasm.exportHwpxWithReport() : wasm.exportHwpWithReport();
  } catch {
    throw new McpSaveError('Could not export the current document safely.');
  }
  const { bytes, contentLoss } = artifact;
  if (contentLoss.outputFormat !== format || contentLoss.count || contentLoss.losses.length) {
    throw new McpSaveError('Save blocked: the export may lose document content.');
  }
  if (!bytes.byteLength) throw new McpSaveError('The document export was empty.');
  // Encode complete triples so only the last chunk may contain padding.
  const chunks: string[] = [];
  const chunkSize = 3 * 4096;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + chunkSize))));
  }
  return chunks.join('');
}
