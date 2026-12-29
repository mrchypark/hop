import type { WasmBridge } from '@/upstream/core';
import type { DocumentExport, HwpDocument } from '@wasm/rhwp.js';
import { findOperation, type OperationSpec } from './mcp-catalog';
import { validateOperationOptions } from './mcp-options';
import { McpRequestError, type OperationCall } from './mcp-request';

type Params = OperationCall['params'];
type Parameter = OperationSpec['parameters'][number];
const MiB = 1024 * 1024;
const encoder = new TextEncoder();
const MAX_CELLS = 10_000;

function fail(message: string): never {
  throw new McpRequestError(message);
}

function record(value: unknown): value is Params {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function checkSize(text: string, limit: number, message: string) {
  if (text.length > limit || encoder.encode(text).length > limit) fail(message);
}

function decodeBytes(text: string): Uint8Array {
  if (!text || text.length % 4 || text.length > 4 * Math.ceil(8 * MiB / 3)) {
    fail('Expected nonempty base64 data up to 8 MiB.');
  }
  let raw: string;
  try { raw = atob(text); } catch { fail('Invalid base64 data.'); }
  // atob accepts whitespace, missing padding and nonzero trailing bits.
  if (raw.length > 8 * MiB || btoa(raw) !== text) fail('Invalid or oversized base64 data.');
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function encodeBytes(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array)) fail('Expected binary document data.');
  if (bytes.length >= 12 * MiB) fail('Binary result exceeds the 16 MiB response limit.');
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
  }
  return btoa(chunks.join(''));
}

// wasm-bindgen exposes integer, signed, and floating point arguments alike as number.
// Prevent implicit wrapping, including Rust's narrower casts after the WASM boundary.
function bounds(operation: string, key: string): [number, number] {
  if (key === 'lang') return [0, 6];
  if (/^(color|field_id|list_id|char_shape_id)$/.test(key)) return [0, 0xffffffff];
  if (/^(apply_to|current_apply_to|field_type|template_id|style_id|mode)$/.test(key)) return [0, 255];
  if (/^(numbering_id|para_shape_id|(.+_)?(row|col)(_idx)?)$/.test(key)) return [0, 65535];
  if (key === 'start_num') return [operation === 'insertNewNumber' ? 1 : 0, 65535];
  if (key === 'spacing_hu') return [-32768, 32767];
  if (key === 'column_count') return [1, 255];
  if (key === 'column_type') return [0, 2];
  if (key === 'same_width') return [0, 1];
  if (/^(row_count|col_count|n_rows|m_cols)$/.test(key)) return [1, 1000];
  if (/^natural_(width|height)_px$/.test(key)) return [0, 65535];
  if (/^(ctrl_idx|edited_cell|preview_page_hint)$/.test(key)
    || (operation === 'setMemoShape' && key === 'section_idx')
    || (/^(get|set)EquationProperties$/.test(operation) && /^cell(_para)?_idx$/.test(key))) {
    return [-1, 16 * MiB];
  }
  if (/^(x|y|preferred_x|s[xy]|e[xy]|d[xy]|delta(_h|_v)?|direction|d_width|d_height|(paper_)?offset_[xy]_hu|horz_offset|vert_offset)$/.test(key)) {
    return [-16 * MiB, 16 * MiB];
  }
  return [0, 16 * MiB];
}

function numberArg(operation: string, key: string, value: unknown): number {
  // The engine uses u32::MAX for body context, or "all" when unlocking controls.
  if (value === 0xffffffff && (
    (/^(moveVertical(Ex)?|getCursorRectOnLine)$/.test(operation) && /^(parent_para|control|cell|cell_para)_idx$/.test(key))
    || (operation === 'setControlLock' && /^(para_in_list|control_index)$/.test(key))
  )) return value;
  const [min, max] = bounds(operation, key);
  const fractional = /^(x|y|preferred_x|dpi|scale)$/.test(key);
  if (typeof value !== 'number' || !Number.isFinite(value) || (!fractional && !Number.isInteger(value))
    || value < min || value > max) fail(`Invalid number for ${key}.`);
  return value;
}

function checkTable(fields: Params) {
  const dimension = (key: string, fallback: number): number => {
    const camel = key.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());
    if (Object.hasOwn(fields, camel)) return numberArg('', key, fields[camel]);
    if (Object.hasOwn(fields, key)) return numberArg('', key, fields[key]);
    return fallback;
  };
  const rows = dimension('row_count', 2);
  const cols = dimension('col_count', 2);
  const height = Math.abs(dimension('end_row', 0) - dimension('start_row', 0)) + 1;
  const width = Math.abs(dimension('end_col', 0) - dimension('start_col', 0)) + 1;
  const split = dimension('n_rows', 1) * dimension('m_cols', 1);
  if (rows * cols > MAX_CELLS || height * width * split > MAX_CELLS) {
    fail('Table operation exceeds 10000 cells.');
  }
}

// The HTML importer sizes its occupancy grid by row count times the widest row.
function checkHtml(html: string) {
  let rows = 0, cols = 0, widest = 0, area = 0;
  for (const [token] of html.matchAll(/<tr|<t[hd][^<>]*>?/gi)) {
    if (/^<tr/i.test(token)) { rows++; cols = 0; continue; }
    let width = 1, height = 1;
    for (const [, attr, raw] of token.matchAll(/(colspan|rowspan)\s*=\s*["']([^"']*)["']/gi)) {
      const span = Number(raw);
      if (!Number.isInteger(span) || span < 1 || span > 1000) fail('Invalid HTML table span.');
      if (attr.toLowerCase() === 'colspan') width = Math.max(width, span);
      else height = Math.max(height, span);
    }
    cols += width;
    widest = Math.max(widest, cols);
    area += width * height;
    if (area > MAX_CELLS || widest * rows > MAX_CELLS) fail('HTML table too large.');
  }
}

function validateJson(operation: string, value: unknown, depth = 0): void {
  if (depth > 48) fail('JSON nesting limit exceeded.');
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 0xffffffff) return;
  if (Array.isArray(value)) {
    if (value.length > 100_000) fail('JSON array too large.');
    for (const item of value) validateJson(operation, item, depth + 1);
    return;
  }
  if (!record(value)) fail('Invalid JSON value.');
  if (['rowCount', 'colCount', 'nRows', 'mCols', 'endRow', 'endCol', 'row_count', 'col_count']
    .some(key => Object.hasOwn(value, key))) {
    // The engine's Ex methods search for these keys in the serialized string.
    if (depth && /^(createTable|splitTable)/.test(operation)) fail('Nested table dimensions are not allowed.');
    checkTable(value);
  }
  for (const [key, item] of Object.entries(value)) {
    if (key === 'html' && typeof item === 'string') checkHtml(item);
    if (/(?:Idx|Index|Count|Length|^charOffset|^count|^length|^naturalWidthPx|^naturalHeightPx)$/.test(key)
        && typeof item === 'number') {
      if (key.length > 64) fail('Invalid JSON numeric field.');
      const numericKey = key.replace(/[A-Z]/g, ch => '_' + ch.toLowerCase());
      try { numberArg(operation, numericKey, item); } catch { fail('JSON index or size out of range.'); }
    }
    validateJson(operation, item, depth + 1);
  }
}

function jsonArg(operation: string, key: string, value: unknown): string {
  if (key === 'cell_path_json' && value === '' && [
    'insertPicture', 'assignPictureImage', 'exportControlHtml', 'getControlImageData', 'getControlImageMime',
  ].includes(operation)) return '';
  if (typeof value === 'string') {
    checkSize(value, 8 * MiB, 'JSON parameter exceeds 8 MiB.');
    try { value = JSON.parse(value); } catch { fail(`Invalid JSON for ${key}.`); }
  }
  if (!record(value) && !Array.isArray(value)) fail(`Expected JSON object or array for ${key}.`);
  validateJson(operation, value);
  if (key === 'options_json') {
    if (!record(value)) fail('Expected a JSON options object.');
    validateOperationOptions(operation, value);
  }
  // Serialize the validated tree, not the input string with potentially duplicate keys.
  const json = JSON.stringify(value);
  checkSize(json, 8 * MiB, 'JSON parameter exceeds 8 MiB.');
  return json;
}

function argument(operation: string, param: Parameter, params: Params): unknown {
  const { name, type, optional } = param;
  if (!Object.hasOwn(params, name)) {
    if (optional) return undefined;
    fail(`Missing parameter: ${name}.`);
  }
  const value = params[name];
  if (value === null && optional && type.includes('null')) return null;
  const kind = type.split(' | ')[0];
  if (kind === 'number') return numberArg(operation, name, value);
  if (kind === 'boolean' && typeof value === 'boolean') return value;
  if (kind === 'Uint8Array' && typeof value === 'string') return decodeBytes(value);
  if (kind === 'string' && /(^|_)json$/.test(name)) return jsonArg(operation, name, value);
  if (kind !== 'string' || typeof value !== 'string') fail(`Invalid type for ${name}.`);
  if (name === 'query' && !value.length) fail('Search query cannot be empty.');
  if (name === 'password') {
    if (!value.length) fail('Export password cannot be empty.');
    checkSize(value, 1024, 'Export password exceeds 1024 UTF-8 bytes.');
  }
  if (operation.startsWith('findOrCreateFontId') && !value.trim()) fail('Font name cannot be empty.');
  const limit = /^(query|script|formula)$/.test(name) ? 65536 : MiB;
  checkSize(value, limit, `String parameter too large: ${name}.`);
  if (name === 'html') checkHtml(value);
  return value;
}

// Text ranges can themselves contain a JSON document, including {"ok":false}.
const rawText = new Set([
  'getTextRange', 'getTextInCell', 'getTextInCellByPath', 'getTextInCellEx',
]);

function resultValue(spec: OperationSpec, value: unknown): unknown {
  if (spec.returns === 'DocumentExport') {
    const report = value as DocumentExport;
    try {
      const contentLoss = JSON.parse(report.contentLoss());
      const bytes = report.hasBytes() ? encodeBytes(report.takeBytes()) : null;
      return { bytes, contentLoss };
    } finally { report.free(); }
  }
  if (value instanceof Uint8Array) return encodeBytes(value);
  if (typeof value === 'string') {
    checkSize(value, 16 * MiB, 'Operation result exceeds 16 MiB.');
    if (rawText.has(spec.name) || !/^\s*(?:[{"\[]|null$|true$|false$)/.test(value)) return value;
    try { value = JSON.parse(value); } catch { fail('Invalid document engine JSON result.'); }
  }
  if (record(value) && (value.error || value.ok === false || value.success === false)) {
    fail('Document engine rejected the operation.');
  }
  if (spec.mode === 'edit' && value === false) fail('Document edit was not applied.');
  // Style and font ids are zero-based; bullet and numbering ids start at one.
  // setNumberingCharShape returns u32::MAX on a successful removal.
  if (spec.mode === 'edit' && spec.returns === 'number') {
    const oneBased = /^(create|ensureDefault)(Bullet|Numbering)$/.test(spec.name);
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (oneBased ? 1 : 0)) {
      if (spec.name.startsWith('findOrCreateFontId')) fail('Font registration failed.');
      fail('Document engine returned an invalid edit identifier.');
    }
  }
  return value ?? null;
}

// replaceAll can multiply one valid argument by every match in the live document.
// Count here, not at preparation time: preceding edits in a batch may add matches.
function checkReplacement(document: HwpDocument, args: unknown[]) {
  const [query, replacement, sensitive] = args as Parameters<HwpDocument['replaceAll']>;
  if (!replacement) return;
  const json = document.searchAllText(query, sensitive, true);
  checkSize(json, 16 * MiB, 'Too many replacement matches.');
  const hits: unknown = JSON.parse(json);
  if (!Array.isArray(hits) || hits.length * encoder.encode(replacement).length > MiB) {
    fail('Total replacement text exceeds 1 MiB.');
  }
}

export function prepareOperation(call: OperationCall, mode: 'query' | 'edit'): (wasm: WasmBridge) => unknown {
  const { operation, params } = call;
  const spec = typeof operation === 'string' && findOperation(operation);
  if (!spec || spec.name !== operation) fail('Unknown document operation.');
  if (spec.mode !== mode) fail(`This operation requires hop_${spec.mode}.`);
  if (!record(params) || Object.keys(params).some(key => !spec.parameters.some(p => p.name === key))) {
    fail('Unknown or invalid operation parameters.');
  }
  const args = spec.parameters.map(param => argument(operation, param, params));
  checkTable(params);

  return wasm => {
    try {
      const document = wasm.borrowDocumentHandle();
      if (!document) fail('No open document.');
      const method = Reflect.get(document, spec.name);
      if (typeof method !== 'function') fail('Document operation is unavailable.');
      if (operation === 'replaceAll') checkReplacement(document, args);
      return resultValue(spec, Reflect.apply(method, document, args));
    } catch (error) {
      if (error instanceof McpRequestError) throw error;
      fail('Document engine operation failed.');
    }
  };
}
