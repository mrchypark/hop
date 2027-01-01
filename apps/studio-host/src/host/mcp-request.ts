type Args = Record<string, unknown>;
type Target = { documentId: string };
export type SaveRequest = Target & { requestId: string } & (
  | { tool: 'hop_save' }
  | { tool: 'hop_save_as'; path: string }
);
export type OperationCall = { operation: string; params: Record<string, unknown> };
export type OperationList = { filter: string; offset: number; limit: number };
export type EditorRequest =
  | { tool: 'hop_get_document' | 'hop_new_document' }
  | { tool: 'hop_import_document'; format: 'hwp' | 'hwpx'; data: string }
  | SaveRequest
  | ({ tool: 'hop_list_operations' } & OperationList)
  | ({ tool: 'hop_query' | 'hop_edit' } & Target & OperationCall)
  | ({ tool: 'hop_batch'; operations: OperationCall[] } & Target)
  | ({ tool: 'hop_read_text'; section: number; startParagraph: number; paragraphCount: number } & Target)
  | ({ tool: 'hop_insert_text'; text: string } & Target)
  | ({ tool: 'hop_undo' | 'hop_redo' } & Target);

export class McpRequestError extends Error {}

function invalid(message = 'Invalid editor request.'): never {
  throw new McpRequestError(message);
}

function isObject(value: unknown): value is Args {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function operationCall(value: unknown): OperationCall {
  if (!isObject(value)) invalid('Expected an operation object.');
  const { operation, params = {}, ...extra } = value;
  if (Object.keys(extra).length) invalid();
  if (typeof operation !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(operation)
    || ['constructor', '__proto__', 'prototype'].includes(operation)) {
    invalid('Expected an operation name from hop_list_operations.');
  }
  if (!isObject(params)) invalid('Operation params must be an object.');
  return { operation, params };
}

function operationList(fields: Args): OperationList {
  const { filter = '', offset = 0, limit = 40, ...extra } = fields;
  if (Object.keys(extra).length) invalid();
  if (typeof filter !== 'string') invalid('Operation filter must be a string.');
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > 0xffffffff) {
    invalid('Expected a nonnegative 32-bit operation offset.');
  }
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    invalid('Operation list limit must be 1 to 100.');
  }
  return { filter, offset, limit };
}

const MAX_IMPORT_BYTES = 8 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

function importDocument(fields: Args): Extract<EditorRequest, { tool: 'hop_import_document' }> {
  const { format, data, ...extra } = fields;
  if (Object.keys(extra).length || (format !== 'hwp' && format !== 'hwpx')) {
    invalid('Expected hwp or hwpx and document data only.');
  }
  if (typeof data !== 'string' || !data || data.length % 4 !== 0) invalid('Invalid base64 document data.');
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  if (data.length / 4 * 3 - padding > MAX_IMPORT_BYTES) invalid('Document exceeds 8 MiB.');
  const body = data.slice(0, data.length - padding);
  // Padding leaves two or four unused bits. Require zeroes without decoding the document here.
  if (/[^A-Za-z0-9+/]/.test(body) || (padding === 1 && !/[AEIMQUYcgkosw048]$/.test(body))
    || (padding === 2 && !/[AQgw]$/.test(body))) invalid('Invalid base64 document data.');
  return { tool: 'hop_import_document', format, data };
}

function index(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid();
  return value;
}

function parseRequest(payload: Args, label: string, requestId: string): EditorRequest {
  const { tool, arguments: args } = payload;
  if (!isObject(args)) invalid();
  const { windowLabel, ...fields } = args;
  if (windowLabel !== label) throw new McpRequestError('Wrong editor window.');
  if (tool === 'hop_import_document') return importDocument(fields);
  if (tool === 'hop_list_operations') return { tool, ...operationList(fields) };
  if (tool === 'hop_get_document' || tool === 'hop_new_document') {
    if (Object.keys(fields).length) invalid();
    return { tool };
  }
  const { documentId, ...options } = fields;
  if (typeof documentId !== 'string' || !documentId.trim()) invalid('Expected a document ID.');
  switch (tool) {
    case 'hop_query':
    case 'hop_edit':
      return { tool, documentId, ...operationCall(options) };
    case 'hop_batch': {
      const { operations, ...extra } = options;
      if (Object.keys(extra).length || !Array.isArray(operations) || operations.length < 1 || operations.length > 32) {
        invalid('Expected 1 to 32 batch operations.');
      }
      return { tool, documentId, operations: operations.map(operationCall) };
    }
    case 'hop_read_text': {
      const { section = 0, startParagraph = 0, paragraphCount = 20, ...extra } = options;
      const count = index(paragraphCount);
      if (Object.keys(extra).length || count < 1 || count > 100) invalid();
      return { tool, documentId, section: index(section), startParagraph: index(startParagraph), paragraphCount: count };
    }
    case 'hop_insert_text': {
      const { text, ...extra } = options;
      if (Object.keys(extra).length || typeof text !== 'string' || !text || text.length > 16384
        || new TextEncoder().encode(text).length > 16384 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) invalid();
      return { tool, documentId, text };
    }
    case 'hop_save_as': {
      const { path, ...extra } = options;
      // Accept POSIX, drive-rooted and UNC paths. The native side validates
      // the host filesystem and exclusively creates the destination.
      if (Object.keys(extra).length || typeof path !== 'string' || /[\x00-\x1f\x7f-\x9f]/.test(path)
        || !/^(?:\/|[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+[\\/])/i.test(path)
        || !/[\\/][^\\/]+\.hwpx?$/i.test(path)) {
        invalid('Use an absolute path to a new .hwp or .hwpx file.');
      }
      return { tool, documentId, requestId, path };
    }
    case 'hop_save':
      if (Object.keys(options).length) invalid();
      return { tool, documentId, requestId };
    case 'hop_undo':
    case 'hop_redo':
      if (Object.keys(options).length) invalid();
      return { tool, documentId };
    default:
      invalid();
  }
}

type Execute = (request: EditorRequest) => Promise<object>;

export async function installMcpListener(execute: Execute): Promise<() => void> {
  const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow');
  const { Channel, invoke } = await import('@tauri-apps/api/core');
  const editor = getCurrentWebviewWindow();
  const channel = new Channel<Args>();
  let disposed = false;
  channel.onmessage = async payload => {
    const requestId = payload?.requestId;
    if (typeof requestId !== 'string' || !requestId || requestId.length > 128) return;
    let result: object | null = null;
    let error: string | null = null;
    try {
      const request = parseRequest(payload, editor.label, requestId);
      const expiresAt = index(payload.expiresAt);
      if (expiresAt <= Date.now()) throw new McpRequestError('Editor request expired.');
      // A queued message may outlive its server even if MCP is already back on.
      const active = await invoke<boolean>('is_mcp_request_active', { requestId });
      if (active !== true || disposed || expiresAt <= Date.now()) throw new McpRequestError('Editor request expired.');
      const response = await execute(request);
      const json = JSON.stringify(response);
      if (json.length > MAX_RESPONSE_BYTES || new TextEncoder().encode(json).length > MAX_RESPONSE_BYTES) {
        invalid('Editor response exceeds 16 MiB.');
      }
      result = response;
    } catch (cause) {
      error = cause instanceof McpRequestError ? cause.message : 'Editor request failed.';
    }
    // The originating window or native deadline may be gone. Never retry a mutation.
    await invoke('complete_mcp_request', { requestId, result, error }).catch(() => {});
  };
  await invoke('register_mcp_editor', { channel });
  return () => {
    disposed = true;
    channel.onmessage = () => {};
  };
}
