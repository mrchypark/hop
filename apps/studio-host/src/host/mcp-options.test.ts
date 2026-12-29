import { describe, expect, it, vi } from 'vitest';
import type { WasmBridge } from '@/upstream/core';
import init, { HwpDocument } from '../../vendor/rhwp-core/rhwp.js';
import { findOperation, listOperations } from './mcp-catalog';
import { prepareOperation } from './mcp-operation';
import { validateOperationOptions } from './mcp-options';
import { McpRequestError } from './mcp-request';

type Fields = Record<string, unknown>;
const body = { sectionIdx: 0, paraIdx: 0 };
const parent = { sectionIdx: 0, parentParaIdx: 0 };
const table = { ...parent, controlIdx: 0 };
const cell = { ...table, cellIdx: 1 };
const paragraph = { ...cell, cellParaIdx: 0 };
const range = { startCellParaIdx: 0, startCharOffset: 0, endCellParaIdx: 0, endCharOffset: 1 };
const grid = { ...table, startRow: 0, startCol: 0, endRow: 0, endCol: 1 };
const split = { nRows: 2, mCols: 2 };
const path = JSON.stringify([{ controlIndex: 0, cellIndex: 1, cellParaIndex: 0 }]);
const target = { section: 0, para: 0, cellPath: [[0, 1, 0]] };
const link = { target, fieldId: 1 };
const samples: Record<string, Fields> = {
  exportSelectionInCellHtmlEx: { ...cell, ...range },
  getSelectionRectsInCellEx: { ...cell, ...range },
  getSelectionRectsInCellByPathEx: { ...parent, path, ...range },
  getFieldInfoAtInCellEx: paragraph,
  getTextInCellEx: { ...paragraph, count: 1 },
  moveVerticalEx: { ...body, delta: -1, preferredX: 2.5 },
  insertTextInCellEx: { ...paragraph, text: 'x' },
  pasteHtmlInCellEx: { ...paragraph, html: '<p>x</p>' },
  deleteTextInCellEx: { ...paragraph, count: 1 },
  deleteRangeInCellEx: { ...cell, ...range },
  applyCharFormatInCellEx: {
    secIdx: 0, parentParaIdx: 0, controlIdx: 0, cellIdx: 1, cellParaIdx: 0,
    startOffset: 0, endOffset: 1, props: { bold: true },
  },
  setFormValueInCellEx: {
    sec: 0, tablePara: 0, tableCi: 0, cellIdx: 1, cellPara: 0, formCi: 0, value: { value: 'x' },
  },
  setNoteEquationPropertiesEx: {
    ...parent, kind: 'footnote', noteControlIdx: 0, noteParaIdx: 0, innerControlIdx: 0, props: {},
  },
  insertClickHereFieldEx: body,
  insertClickHereFieldInCellEx: paragraph,
  insertClickHereFieldByPathEx: { ...parent, path },
  removeFieldAtInCellEx: paragraph,
  createTableEx: { ...body, charOffset: 0, rowCount: 1, colCount: 2 },
  evaluateTableFormulaEx: { ...table, targetRow: 0, targetCol: 1, formula: 'SUM(A1)' },
  mergeTableCellsEx: grid,
  splitTableCellIntoEx: { ...table, row: 0, col: 1, ...split },
  splitTableCellsInRangeEx: { ...grid, ...split },
  moveLineEndpointEx: { sec: 0, para: 0, ci: 0, sx: -2, sy: 0, ex: 1, ey: -1 },
  setPageHideEx: { sec: 0, para: 0 },
  insertPictureEx: { ...body, width: 100, height: 100, naturalWidthPx: 2, naturalHeightPx: 2 },
  insertHyperlinkEx: { target, start: 0, end: 1, uri: 'https://example.org' },
  updateHyperlinkEx: { ...link, bookmark: 'destination' },
  replaceHyperlinkTextEx: { ...link, text: 'x' },
  removeHyperlinkEx: link,
};

describe('pinned Ex option contracts', () => {
  it('discovers frozen key lists for exactly the exposed Ex operations', () => {
    const names: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = listOperations({ filter: '', offset, limit: 100 });
      for (const op of page.operations) {
        if (!op.name.endsWith('Ex')) {
          expect(op).not.toHaveProperty('options');
          continue;
        }
        names.push(op.name);
        const options = op.options!;
        expect(options, op.name).toBeDefined();
        expect(Object.isFrozen(options)).toBe(true);
        expect(Object.isFrozen(options.required)).toBe(true);
        expect(Object.isFrozen(options.optional)).toBe(true);
        const keys = Object.keys(samples[op.name]).filter(k => !options.exactlyOneOf?.includes(k));
        expect([...options.required].sort(), op.name).toEqual(keys.sort());
        for (const key of options.optional) {
          expect(options.required).not.toContain(key);
          expect(() => validateOperationOptions(op.name, { ...samples[op.name], [key]: {} }))
            .toThrow(McpRequestError);
        }
      }
      offset = page.nextOffset;
    }
    expect(names).toEqual(Object.keys(samples).sort());
    expect(findOperation('insertTextInCellEx')?.options).toEqual({
      required: ['sectionIdx', 'parentParaIdx', 'controlIdx', 'cellIdx', 'cellParaIdx', 'text'],
      optional: ['charOffset'],
    });
    expect(findOperation('createTableEx')?.options?.optional).toEqual(['treatAsChar', 'colWidths', 'rowHeights']);
    expect(findOperation('insertHyperlinkEx')?.options?.exactlyOneOf).toEqual(['uri', 'bookmark']);
    expect(Object.isFrozen(findOperation('updateHyperlinkEx')?.options?.exactlyOneOf)).toBe(true);
  });

  it.each(Object.entries(samples))('checks required fields for %s before dispatch', (operation, fields) => {
    const params = operation === 'insertPictureEx' ? { options_json: fields, image_data: 'AA==' } : { options_json: fields };
    expect(prepareOperation({ operation, params }, findOperation(operation)!.mode)).toBeTypeOf('function');
    for (const key of Object.keys(fields)) {
      const missing = { ...fields };
      delete missing[key];
      expect(() => validateOperationOptions(operation, missing), key).toThrow(McpRequestError);
      expect(() => validateOperationOptions(operation, { ...fields, [key]: null }), key).toThrow(McpRequestError);
      if (typeof fields[key] === 'number') {
        for (const bad of ['1', true, key === 'preferredX' ? NaN : 0.5, 2 ** 32]) {
          expect(() => validateOperationOptions(operation, { ...fields, [key]: bad }), key).toThrow(McpRequestError);
        }
      }
    }
  });

  it('rejects unknown keys without disclosing them, and does not reinterpret other APIs', () => {
    const check = (fields: Fields) => validateOperationOptions('insertTextInCellEx', fields);
    expect(() => check({ ...samples.insertTextInCellEx, privateKey: 'private value' })).toThrow(/^Unknown operation option\.$/);
    expect(() => check(Object.create(samples.insertTextInCellEx))).toThrow(McpRequestError);
    expect(() => check({ ...samples.insertTextInCellEx, constructor: 1 })).toThrow(McpRequestError);
    expect(() => validateOperationOptions('unknownEx', {})).toThrow(McpRequestError);
    expect(() => validateOperationOptions('createMasterPage', { custom: true })).not.toThrow();
  });

  it('rejects nested shadow addresses in free-form payloads regardless of key order', () => {
    const { props, ...address } = samples.applyCharFormatInCellEx;
    for (const nested of [{ cellIdx: 0 }, { style: [{ startOffset: 0 }] }, { 'x"secIdx': 0 }]) {
      expect(() => validateOperationOptions('applyCharFormatInCellEx', { props: nested, ...address }))
        .toThrow(McpRequestError);
    }
    expect(() => validateOperationOptions('setFormValueInCellEx', {
      ...samples.setFormValueInCellEx, value: { tablePara: 0 },
    })).toThrow(McpRequestError);
  });

  it('checks signed offsets, narrowing casts, boolean flags and optional table dimensions', () => {
    const picture = (extra: Fields) => validateOperationOptions('insertPictureEx', { ...samples.insertPictureEx, ...extra });
    picture({ paperOffsetXHu: -1, paperOffsetYHu: null, cellPath: '' });
    picture({ cellPath: '[]' });
    picture({ cellPath: path });
    expect(() => picture({ naturalWidthPx: 65536 })).toThrow(McpRequestError);
    expect(() => picture({ paperOffsetXHu: 0.1 })).toThrow(McpRequestError);
    expect(() => validateOperationOptions('mergeTableCellsEx', { ...grid, startRow: 65536 })).toThrow(McpRequestError);
    const create = (extra: Fields) => validateOperationOptions('createTableEx', { ...samples.createTableEx, ...extra });
    create({ treatAsChar: true, colWidths: [200, 300], rowHeights: [500] });
    for (const extra of [{ colWidths: ['4'] }, { rowHeights: [-1] }, { treatAsChar: 1 }, { rowCount: 0 }]) {
      expect(() => create(extra)).toThrow(McpRequestError);
    }
  });

  it('requires a complete moveVerticalEx cell context or a body context', () => {
    const move = (extra: Fields) => validateOperationOptions('moveVerticalEx', { ...samples.moveVerticalEx, ...extra });
    move(paragraph);
    move({ parentParaIdx: 0xffffffff });
    for (const bad of [{ cellIdx: 1 }, { parentParaIdx: 0 }, { ...paragraph, cellIdx: 0xffffffff }]) {
      expect(() => move(bad)).toThrow(McpRequestError);
    }
  });

  it('distinguishes encoded cell paths from hyperlink tuples and rejects ambiguous addresses', () => {
    const byPath = (path: unknown) => validateOperationOptions('insertClickHereFieldByPathEx', { ...parent, path });
    byPath(JSON.stringify(JSON.parse(path), null, 2));
    for (const bad of ['', '[]', 'invalid', JSON.parse(path), '[{"controlIndex":1}]',
      path.replace(':1', ':1e1'), path.replace(':1', ':"1"'), path.replace(':1', ':0,"cellIndex":1')]) {
      expect(() => byPath(bad)).toThrow(McpRequestError);
    }
    const update = (extra: Fields) => validateOperationOptions('updateHyperlinkEx', { ...samples.updateHyperlinkEx, ...extra });
    update({ target: { ...target, cellPath: [] }, uri: null });
    expect(() => update({ uri: 'https://example.org' })).toThrow(McpRequestError);
    for (const cellPath of [path, JSON.parse(path), [[0, 0]], [[1, -1, 0]]]) {
      expect(() => update({ target: { ...target, cellPath } })).toThrow(McpRequestError);
    }
  });

  it('never redirects malformed edits to cell zero in the shipped WASM', async () => {
    const { readFileSync } = await vi.importActual<{ readFileSync: (path: URL) => Uint8Array }>('node:fs');
    await init({ module_or_path: readFileSync(new URL('../../vendor/rhwp-core/rhwp_bg.wasm', import.meta.url)) });
    const document = HwpDocument.createEmpty();
    const wasm = { borrowDocumentHandle: () => document } as WasmBridge;
    try {
      document.createBlankDocument();
      const { paraIdx, controlIdx } = JSON.parse(document.createTable(0, 0, 0, 1, 2));
      const address = { ...parent, parentParaIdx: paraIdx, controlIdx, cellParaIdx: 0, text: 'x' };
      const read = (cellIdx: number) => document.getTextInCell(0, paraIdx, controlIdx, cellIdx, 0, 0, 10);
      const insert = (options_json: unknown) =>
        prepareOperation({ operation: 'insertTextInCellEx', params: { options_json } }, 'edit')(wasm);
      for (const extra of [{}, { cellIndex: 1 }, { cellIdx: '1' }, { cellIdx: -1 },
        { cellIdx: 0.5 }, { cellIdx: 1, charOffest: 3 }, { cellIdx: 1, charOffset: '2' }]) {
        const fields = { ...address, ...extra };
        expect(() => insert(fields)).toThrow(McpRequestError);
        expect(() => insert(JSON.stringify(fields))).toThrow(McpRequestError);
      }
      expect([read(0), read(1)]).toEqual(['', '']);
      insert({ ...address, cellIdx: 1 });
      expect([read(0), read(1)]).toEqual(['', 'x']);
    } finally {
      document.free();
    }
  });
});
