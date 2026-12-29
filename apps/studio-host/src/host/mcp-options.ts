import { McpRequestError } from './mcp-request';

type Fields = Record<string, unknown>;
type Check = (value: unknown) => boolean;
type Rules = Record<string, Check>;

function object(value: unknown): value is Fields {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function integer(min: number, max: number): Check {
  return value => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

const limit = 16 * 1024 * 1024;
const index = integer(0, limit);
const signed = integer(-limit, limit);
const u16 = integer(0, 65535);
const u32 = integer(0, 0xffffffff);
const dimension = integer(1, 1000);
const string: Check = value => typeof value === 'string';
const bool: Check = value => typeof value === 'boolean';
const sizes: Check = value => Array.isArray(value) && value.every(u32);
const paperOffset: Check = value => value === null || signed(value);
const preferredX: Check = value => typeof value === 'number' && Math.abs(value) <= limit
  && !String(value).includes('e'); // json_f64 reads only a decimal prefix.

// wasm_api.rs uses first-match string lookups, not a JSON tree. A key in
// props/value before the real address could redirect an otherwise valid edit.
function shadowsAddress(value: unknown, address: Rules, depth = 0): boolean {
  if (depth > 48) return true;
  if (Array.isArray(value)) return value.some(item => shadowsAddress(item, address, depth + 1));
  if (!object(value)) return false;
  return Object.entries(value).some(([key, item]) =>
    key.includes('"') || Object.hasOwn(address, key) || shadowsAddress(item, address, depth + 1));
}

function payload(address: Rules): Check {
  return value => object(value) && !shadowsAddress(value, address);
}

function exact(value: unknown, rules: Rules): boolean {
  return object(value) && Object.keys(value).length === Object.keys(rules).length
    && Object.entries(rules).every(([key, check]) => Object.hasOwn(value, key) && check(value[key]));
}

const pathEntry = { controlIndex: index, cellIndex: index, cellParaIndex: index };
function cellPath(value: unknown, allowBody = false): boolean {
  if (typeof value !== 'string') return false;
  if (allowBody && value === '') return true;
  let steps: unknown;
  try { steps = JSON.parse(value); } catch { return false; }
  // The path is itself a serialized string. Rust reads the first matching
  // decimal prefix; forbid duplicate keys, escaped names and exponent notation.
  return Array.isArray(steps) && (allowBody || steps.length > 0)
    && steps.every(step => exact(step, pathEntry))
    && JSON.stringify(steps) === value.replace(/\s/g, '');
}

// wasm_api/hyperlink.rs uses serde and triples, not the string path format.
const linkPath: Check = value => Array.isArray(value)
  && value.every(step => Array.isArray(step) && step.length === 3 && step.every(index));
const target: Check = value => exact(value, { section: index, para: index, cellPath: linkPath });
const destination: Check = value => value === null || string(value);
const linkOptions = { uri: destination, bookmark: destination };
const link = { target, fieldId: u32 };

const body = { sectionIdx: index, paraIdx: index };
const parent = { sectionIdx: index, parentParaIdx: index };
const table = { ...parent, controlIdx: index };
const cell = { ...table, cellIdx: index };
const paragraph = { ...cell, cellParaIdx: index };
const byPath = { ...parent, path: cellPath };
const offset = { charOffset: index };
const field = { ...offset, isTextbox: bool };
const clickHere = { ...offset, guide: string, memo: string, name: string, editable: bool };
const hints = { startPageHint: index, endPageHint: index };
const range = {
  startCellParaIdx: index, startCharOffset: index, endCellParaIdx: index, endCharOffset: index,
};
const grid = { startRow: u16, startCol: u16, endRow: u16, endCol: u16 };
const split = { nRows: dimension, mCols: dimension };
const format = {
  secIdx: index, parentParaIdx: index, controlIdx: index, cellIdx: index, cellParaIdx: index,
  startOffset: index, endOffset: index,
};
const form = { sec: index, tablePara: index, tableCi: index, cellIdx: index, cellPara: index, formCi: index };
const note = {
  ...parent, noteControlIdx: index, noteParaIdx: index, innerControlIdx: index,
  kind: (value: unknown) => value === 'footnote' || value === 'endnote',
};
const contextIndex: Check = value => index(value) || value === 0xffffffff;
const context = {
  parentParaIdx: contextIndex, controlIdx: contextIndex, cellIdx: contextIndex, cellParaIdx: contextIndex,
};

function schema(required: Rules, optional: Rules = {}, exactlyOneOf?: string[]) {
  return { required, optional, exactlyOneOf };
}

// Keep the exact pinned spellings. Missing required addresses otherwise become
// zero in rhwp, and misspelled optional offsets silently become paragraph start.
const schemas: Record<string, ReturnType<typeof schema>> = {
  exportSelectionInCellHtmlEx: schema({ ...cell, ...range }),
  getSelectionRectsInCellEx: schema({ ...cell, ...range }, hints),
  getSelectionRectsInCellByPathEx: schema({ ...byPath, ...range }, hints),
  getFieldInfoAtInCellEx: schema(paragraph, field),
  getTextInCellEx: schema({ ...paragraph, count: index }, offset),
  moveVerticalEx: schema({ ...body, delta: signed, preferredX }, { ...offset, ...context }),
  insertTextInCellEx: schema({ ...paragraph, text: string }, offset),
  pasteHtmlInCellEx: schema({ ...paragraph, html: string }, offset),
  deleteTextInCellEx: schema({ ...paragraph, count: index }, offset),
  deleteRangeInCellEx: schema({ ...cell, ...range }),
  applyCharFormatInCellEx: schema({ ...format, props: payload(format) }),
  setFormValueInCellEx: schema({ ...form, value: payload(form) }),
  setNoteEquationPropertiesEx: schema({ ...note, props: payload(note) }),
  insertClickHereFieldEx: schema(body, clickHere),
  insertClickHereFieldInCellEx: schema(paragraph, { ...clickHere, isTextbox: bool }),
  insertClickHereFieldByPathEx: schema(byPath, clickHere),
  removeFieldAtInCellEx: schema(paragraph, field),
  createTableEx: schema({ ...body, ...offset, rowCount: dimension, colCount: dimension }, {
    treatAsChar: bool, colWidths: sizes, rowHeights: sizes,
  }),
  evaluateTableFormulaEx: schema({ ...table, targetRow: u16, targetCol: u16, formula: string }, {
    writeResult: bool,
  }),
  mergeTableCellsEx: schema({ ...table, ...grid }),
  splitTableCellIntoEx: schema({ ...table, row: u16, col: u16, ...split }, {
    equalRowHeight: bool, mergeFirst: bool,
  }),
  splitTableCellsInRangeEx: schema({ ...table, ...grid, ...split }, { equalRowHeight: bool }),
  moveLineEndpointEx: schema({ sec: index, para: index, ci: index, sx: signed, sy: signed, ex: signed, ey: signed }),
  setPageHideEx: schema({ sec: index, para: index }, {
    hideHeader: bool, hideFooter: bool, hideMaster: bool, hideBorder: bool, hideFill: bool, hidePageNum: bool,
  }),
  insertPictureEx: schema({
    ...body, width: index, height: index, naturalWidthPx: u16, naturalHeightPx: u16,
  }, {
    ...offset, cellPath: value => cellPath(value, true), extension: string, description: string,
    paperOffsetXHu: paperOffset, paperOffsetYHu: paperOffset,
  }),
  insertHyperlinkEx: schema({ target, start: index, end: index }, linkOptions, Object.keys(linkOptions)),
  updateHyperlinkEx: schema(link, linkOptions, Object.keys(linkOptions)),
  replaceHyperlinkTextEx: schema({ ...link, text: string }),
  removeHyperlinkEx: schema(link, { restoreFormatting: bool }),
};

export type OperationOptions = { required: string[]; optional: string[]; exactlyOneOf?: string[] };

export function describeOperationOptions(operation: string): OperationOptions | undefined {
  if (!Object.hasOwn(schemas, operation)) return undefined;
  const { required, optional, exactlyOneOf } = schemas[operation];
  const options: OperationOptions = { required: Object.keys(required), optional: Object.keys(optional) };
  if (exactlyOneOf) options.exactlyOneOf = [...exactlyOneOf];
  Object.freeze(options.required);
  Object.freeze(options.optional);
  if (options.exactlyOneOf) Object.freeze(options.exactlyOneOf);
  return Object.freeze(options);
}

function validateContext(fields: Fields) {
  const keys = Object.keys(context).filter(key => Object.hasOwn(fields, key));
  if (!keys.length) return;
  if (fields.parentParaIdx === 0xffffffff && keys.every(key => fields[key] === 0xffffffff)) return;
  if (keys.length !== Object.keys(context).length || !keys.every(key => index(fields[key]))) {
    throw new McpRequestError('Expected a complete cell address or body context.');
  }
}

export function validateOperationOptions(operation: string, fields: Record<string, unknown>): void {
  if (!operation.endsWith('Ex')) return;
  if (!Object.hasOwn(schemas, operation) || !object(fields)) {
    throw new McpRequestError('Unsupported operation options.');
  }
  const { required, optional, exactlyOneOf } = schemas[operation];
  for (const [key, check] of Object.entries(required)) {
    if (!Object.hasOwn(fields, key) || !check(fields[key])) {
      throw new McpRequestError('Missing or invalid option: ' + key + '.');
    }
  }
  for (const key of Object.keys(fields)) {
    if (Object.hasOwn(required, key)) continue;
    if (!Object.hasOwn(optional, key)) throw new McpRequestError('Unknown operation option.');
    if (!optional[key](fields[key])) throw new McpRequestError('Invalid option: ' + key + '.');
  }
  if (operation === 'moveVerticalEx') validateContext(fields);
  if (exactlyOneOf && exactlyOneOf.filter(key => fields[key] != null).length !== 1) {
    throw new McpRequestError('Specify exactly one hyperlink destination.');
  }
}
