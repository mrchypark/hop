import { beforeAll, describe, expect, it, vi } from 'vitest';
import init, { HwpDocument } from '../../vendor/rhwp-core/rhwp.js';
import type { WasmBridge } from '@/upstream/core';
import { McpRequestError } from './mcp-request';
import { prepareOperation } from './mcp-operation';

const { readFileSync } = await vi.importActual<{ readFileSync: (path: URL) => Uint8Array }>('node:fs');
beforeAll(async () => {
  await init({ module_or_path: readFileSync(new URL('../../vendor/rhwp-core/rhwp_bg.wasm', import.meta.url)) });
});

type Params = Record<string, unknown>;
const start = { section_idx: 0, para_idx: 0, char_offset: 0 };
const picture = {
  ...start, cell_path_json: '', image_data: 'AP8=', width: 200, height: 100,
  natural_width_px: 2, natural_height_px: 1, extension: 'png', description: '',
};
const query = (operation: string, params: Params = {}) => prepareOperation({ operation, params }, 'query');
const edit = (operation: string, params: Params = {}) => prepareOperation({ operation, params }, 'edit');

function bridge(document: object | null) {
  return { borrowDocumentHandle: () => document } as WasmBridge;
}

describe('catalog and borrowed document boundary', () => {
  it('round trips JSON-shaped text, formatting, and a binary export with the shipped WASM', () => {
    const document = HwpDocument.createEmpty();
    const wasm = bridge(document);
    try {
      document.createBlankDocument();
      const text = '{"ok":false,"error":"문서"}';
      expect(edit('insertText', { text, ...start })(wasm)).toMatchObject({ ok: true });
      expect(edit('applyCharFormat', {
        sec_idx: 0, para_idx: 0, start_offset: 0, end_offset: 1, props_json: { bold: true },
      })(wasm)).toMatchObject({ ok: true });
      expect(query('getTextRange', { ...start, count: text.length })(wasm)).toBe(text);
      expect(query('getTextFileUnicode')(wasm)).toContain(text);
      expect(query('getTextFileUnicode')(wasm)).toBeTypeOf('string');
      const data = query('exportHwp')(wasm) as string;
      const copy = new HwpDocument(Uint8Array.from(atob(data), ch => ch.charCodeAt(0)));
      try { expect(copy.getTextRange(0, 0, 0, text.length)).toBe(text); } finally { copy.free(); }
      const report = query('exportHwpxWithReport')(wasm);
      expect(report).toMatchObject({ bytes: expect.any(String), contentLoss: expect.anything() });
      expect(document.getParagraphLength(0, 0)).toBe(text.length);
    } finally { document.free(); }
  });

  it.each(['constructor', 'toString', '__proto__', 'free', 'saveSnapshot', 'setFileName', 'openDocument'])(
    'rejects %s before accessing any handle', name => {
      expect(() => query(name)).toThrow(McpRequestError);
      expect(() => edit(name)).toThrow(McpRequestError);
    },
  );

  it('never falls back to bridge methods, and borrows only at execution', () => {
    const run = query('getSectionCount');
    expect(() => run(bridge(null))).toThrow('No open document');
    const wasm = bridge({});
    wasm.getSectionCount = vi.fn();
    expect(() => run(wasm)).toThrow('unavailable');
    expect(wasm.getSectionCount).not.toHaveBeenCalled();
    const document = { value: 5, getSectionCount() { return this.value; } };
    expect(run(bridge(document))).toBe(5);
  });

  it('rejects wrong mode, unknown keys, missing keys, and non-plain params', () => {
    expect(() => query('insertText', { ...start, text: 'x' })).toThrow('hop_edit');
    expect(() => edit('getSectionCount')).toThrow('hop_query');
    expect(() => edit('insertText', { ...start, text: 'x', path: 'no' })).toThrow(McpRequestError);
    expect(() => edit('insertText', start)).toThrow('text');
    expect(() => query('getSectionCount', Object.create({ inherited: true }))).toThrow(McpRequestError);
    expect(() => query('getSectionCount', JSON.parse('{"__proto__":{}}'))).toThrow(McpRequestError);
  });

  it('sanitizes engine failures and distinguishes plain text from structured errors', () => {
    const run = edit('insertText', { ...start, text: 'x' });
    for (const result of ['{"ok":false}', '{"error":"private"}', '{"success":false}', '{broken']) {
      expect(() => run(bridge({ insertText: () => result }))).toThrow(McpRequestError);
    }
    expect(() => run(bridge({ insertText() { throw new Error('private'); } }))).toThrow(/^Document engine operation failed\.$/);
    const runText = query('getTextRange', { ...start, count: 20 });
    expect(runText(bridge({ getTextRange: () => '{"error":"text"}' }))).toBe('{"error":"text"}');
    expect(query('isEmptyDocument')(bridge({ isEmptyDocument: () => false }))).toBe(false);
    expect(() => edit('deleteStyle', { style_id: 3 })(bridge({ deleteStyle: () => false }))).toThrow(McpRequestError);
  });
});

describe('input limits', () => {
  it.each([null, '0', true, -1, NaN, Infinity, 0.5, 0x100000000])('rejects invalid index %s', section_idx => {
    expect(() => query('getParagraphCount', { section_idx })).toThrow(McpRequestError);
  });

  it('keeps valid signed, floating and unsigned arguments without coercion', () => {
    const hitTest = vi.fn(() => '{}');
    query('hitTest', { page_num: 0, x: -1.5, y: 45.25 })(bridge({ hitTest }));
    expect(hitTest).toHaveBeenCalledWith(0, -1.5, 45.25);
    const moveVertical = vi.fn(() => '{}');
    query('moveVertical', { ...start, delta: -1, preferred_x: -1, parent_para_idx: 0xffffffff,
      control_idx: 0xffffffff, cell_idx: 0xffffffff, cell_para_idx: 0xffffffff })(bridge({ moveVertical }));
    expect(moveVertical).toHaveBeenCalledOnce();
    expect(() => edit('insertEquation', { ...start, script: 'x', font_size: 2000, color: 0xffffffff })).not.toThrow();
    expect(() => edit('setColumnDef', {
      section_idx: 0, column_count: 2, column_type: 1, same_width: 1, spacing_hu: -32769,
    })).toThrow(McpRequestError);
  });

  it('requires a nonempty search query and actual booleans; empty replacement text is valid', () => {
    const params = { query: '', new_text: '', case_sensitive: false };
    expect(() => edit('replaceAll', params)).toThrow('empty');
    expect(() => edit('replaceOne', params)).toThrow('empty');
    expect(() => query('searchAllText', { query: '', case_sensitive: false, include_cells: true })).toThrow('empty');
    expect(() => edit('replaceOne', { ...params, query: 'a', case_sensitive: 1 })).toThrow(McpRequestError);
    expect(() => edit('replaceOne', { ...params, query: 'a' })).not.toThrow();
  });

  it('checks UTF-8 length, not just code units', () => {
    expect(() => edit('insertText', { ...start, text: '가'.repeat(400_000) })).toThrow('too large');
  });

  it('checks replacement expansion using the live document before changing any matches', () => {
    const replaceAll = vi.fn(() => '{"ok":true}');
    const searchAllText = vi.fn(() => '[{},{}]');
    const run = edit('replaceAll', { query: 'x', new_text: '한'.repeat(200_000), case_sensitive: false });
    expect(() => run(bridge({ replaceAll, searchAllText }))).toThrow('replacement');
    expect(searchAllText).toHaveBeenCalledWith('x', false, true);
    expect(replaceAll).not.toHaveBeenCalled();
  });

  it('checks table dimensions and ranges in positional and JSON operations', () => {
    expect(() => edit('createTable', { ...start, row_count: 65536, col_count: 1 })).toThrow(McpRequestError);
    expect(() => edit('createTable', { ...start, row_count: 200, col_count: 200 })).toThrow(McpRequestError);
    expect(() => edit('createTableEx', { options_json: '{"rowCount":500,"colCount":500}' })).toThrow(McpRequestError);
    expect(() => edit('createTableInCellByPath', {
      section_idx: 0, parent_para_idx: 0, cell_path_json: [], char_offset: 0, options_json: { rowCount: 0 },
    })).toThrow(McpRequestError);
    expect(() => edit('splitTableCellsInRangeEx', {
      options_json: { startRow: 1, endRow: 100, startCol: 1, endCol: 100, nRows: 2, mCols: 2 },
    })).toThrow(McpRequestError);
    expect(() => edit('pasteHtml', { ...start, html: '<table><tr><td colspan="65535">x</td></tr></table>' }))
      .toThrow(McpRequestError);
  });

  it('checks JSON strings and objects, and freezes arguments before borrowing', () => {
    for (const options_json of ['{', 'null', null, { rowCount: Infinity }, '[1]', { rowCount: '4' }]) {
      expect(() => edit('createTableEx', { options_json })).toThrow(McpRequestError);
    }
    const params = { options_json: { sectionIdx: 0, paraIdx: 0, charOffset: 0, rowCount: 3, colCount: 2 } };
    const typo = { ...params.options_json, charOffest: 1 };
    for (const options_json of [typo, JSON.stringify(typo)]) {
      expect(() => edit('createTableEx', { options_json })).toThrow(McpRequestError);
    }
    const original = JSON.stringify(params.options_json);
    const run = edit('createTableEx', params);
    params.options_json.rowCount = 999999;
    const createTableEx = vi.fn(() => '{"ok":true}');
    run(bridge({ createTableEx }));
    expect(createTableEx).toHaveBeenCalledWith(original);
    const getTextInCellByPath = vi.fn(() => 'text');
    query('getTextInCellByPath', { section_idx: 0, parent_para_idx: 0, path_json: [{ controlIndex: 1 }],
      char_offset: 0, count: 1 })(bridge({ getTextInCellByPath }));
    expect(getTextInCellByPath).toHaveBeenCalledWith(0, 0, '[{"controlIndex":1}]', 0, 1);
  });

  it('checks font language bounds and negative engine status', () => {
    const name = 'Test';
    for (const lang of [-1, 7, 1.5]) expect(() => edit('findOrCreateFontIdForLang', { lang, name })).toThrow(McpRequestError);
    expect(edit('findOrCreateFontIdForLang', { lang: 6, name })(bridge({ findOrCreateFontIdForLang: () => 0 }))).toBe(0);
    expect(() => edit('findOrCreateFontId', { name })(bridge({ findOrCreateFontId: () => -1 }))).toThrow('Font');
  });

  it('rejects failed style creation without treating zero-based ids or removal as failures', () => {
    const create = edit('createStyle', { json: { name: 'Body' } });
    expect(() => create(bridge({ createStyle: () => -1 }))).toThrow(McpRequestError);
    expect(create(bridge({ createStyle: () => 0 }))).toBe(0);
    expect(() => edit('createNumbering', { json: {} })(bridge({ createNumbering: () => 0 }))).toThrow(McpRequestError);
    expect(edit('setNumberingCharShape', { numbering_id: 1, level: 0 })(
      bridge({ setNumberingCharShape: () => 0xffffffff }),
    )).toBe(0xffffffff);
  });
});

describe('binary inputs and exports', () => {
  it.each(['exportHwpWithPassword', 'exportHwpxWithPassword', 'exportHwpWithPasswordAndReport',
    'exportHwpxWithPasswordAndReport'])('reopens the protected output of %s in WASM', operation => {
    const document = HwpDocument.createEmpty();
    const password = 'test-only';
    try {
      document.createBlankDocument();
      document.insertText(0, 0, 0, '가');
      const output = query(operation, { password })(bridge(document));
      const data = typeof output === 'string' ? output : (output as { bytes: string }).bytes;
      const reopened = HwpDocument.openWithPassword(Uint8Array.from(atob(data), ch => ch.charCodeAt(0)), password);
      try { expect(reopened.getTextRange(0, 0, 0, 1)).toBe('가'); } finally { reopened.free(); }
    } finally { document.free(); }
  });

  it.each(['', 'AA', 'AB==', 'AA==\n', 'AA==AA==', '____', '!!==', [0]])('rejects invalid base64 %#', image_data => {
    expect(() => edit('insertPicture', { ...picture, image_data })).toThrow(McpRequestError);
  });

  it('passes body paths, signed offsets, optional and nullable arguments in declared order', () => {
    const insertPicture = vi.fn(() => '{"ok":true}');
    edit('insertPicture', { ...picture, paper_offset_x_hu: -12 })(bridge({ insertPicture }));
    expect(insertPicture).toHaveBeenCalledWith(0, 0, 0, '', new Uint8Array([0, 255]), 200, 100, 2, 1, 'png', '', -12, undefined);
    const createBullet = vi.fn(() => 2);
    edit('createBullet', { json: {}, image_data: null })(bridge({ createBullet }));
    expect(createBullet).toHaveBeenCalledWith('{}', null, undefined);
  });

  it('bounds passwords without reflecting them in errors', () => {
    for (const operation of ['exportHwpWithPassword', 'exportHwpxWithPassword',
      'exportHwpWithPasswordAndReport', 'exportHwpxWithPasswordAndReport']) {
      expect(() => query(operation, { password: '' })).toThrow('empty');
      expect(() => query(operation, { password: '가'.repeat(342) })).toThrow('1024');
      expect(() => query(operation, { password: 'private' })(bridge({
        [operation]() { throw new Error('private'); },
      }))).toThrow(/^Document engine operation failed\.$/);
    }
  });

  it('preserves loss reports without bytes and always frees just the wrapper', () => {
    const report = { contentLoss: () => '{"lost":1}', free: vi.fn(), takeBytes: vi.fn(), hasBytes: () => false };
    const wasm = bridge({ exportHwpWithReport: () => report });
    expect(query('exportHwpWithReport')(wasm)).toEqual({ bytes: null, contentLoss: { lost: 1 } });
    expect(report.takeBytes).not.toHaveBeenCalled();
    expect(report.free).toHaveBeenCalledOnce();
    report.hasBytes = () => true;
    report.takeBytes.mockImplementation(() => { throw new Error('private'); });
    expect(() => query('exportHwpWithReport')(wasm)).toThrow(McpRequestError);
    expect(report.free).toHaveBeenCalledTimes(2);
  });
});
