import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import init, { HwpDocument } from '../../vendor/rhwp-core/rhwp.js';
import type { WasmBridge } from '@/upstream/core';
import { prepareOperation } from './mcp-operation';

const { readFileSync } = await vi.importActual<{ readFileSync: (path: URL) => Uint8Array }>('node:fs');
const start = { section_idx: 0, para_idx: 0, char_offset: 0 };
type Params = Record<string, unknown>;
type Control = { paraIdx: number; controlIdx: number };
let document: HwpDocument;
const wasm = { borrowDocumentHandle: () => document } as WasmBridge;
const query = (operation: string, params: Params = {}) => prepareOperation({ operation, params }, 'query')(wasm);
const edit = (operation: string, params: Params) => prepareOperation({ operation, params }, 'edit')(wasm);

beforeAll(async () => {
  await init({ module_or_path: readFileSync(new URL('../../vendor/rhwp-core/rhwp_bg.wasm', import.meta.url)) });
});
beforeEach(() => {
  document = HwpDocument.createEmpty();
  document.createBlankDocument();
});
afterEach(() => document.free());

describe('MCP operations on the shipped WASM document', () => {
  it('surfaces createStyle failure for an insertion beyond the current style list', () => {
    const before = query('getStyleList');
    expect(() => edit('createStyle', { json: { name: 'Body', index: 9999 } })).toThrow('invalid edit identifier');
    expect(query('getStyleList')).toEqual(before);
  });

  it('uses the returned control address to rename and remove a bookmark', () => {
    edit('insertText', { ...start, text: '제목' });
    edit('addBookmark', { sec: 0, para: 0, char_offset: 1, name: '목차' });
    const bookmarks = query('getBookmarks') as { ctrlIdx: number }[];
    expect(bookmarks).toMatchObject([{ name: '목차', sec: 0, para: 0 }]);
    const address = { sec: 0, para: 0, ctrl_idx: bookmarks[0].ctrlIdx };
    edit('renameBookmark', { ...address, new_name: '시작' });
    expect(query('getBookmarks')).toMatchObject([{ name: '시작' }]);
    edit('deleteBookmark', address);
    expect(query('getBookmarks')).toEqual([]);
  });

  it('keeps header and footer text separate', () => {
    for (const is_header of [true, false]) {
      const target = { section_idx: 0, is_header, apply_to: 0 };
      edit('createHeaderFooter', target);
      edit('insertTextInHeaderFooter', { ...target, hf_para_idx: 0, char_offset: 0, text: is_header ? '제목' : '출처' });
    }
    for (const is_header of [true, false]) {
      expect(query('getHeaderFooter', { section_idx: 0, is_header, apply_to: 0 }))
        .toMatchObject({ exists: true, text: is_header ? '제목' : '출처' });
    }
  });

  it('writes a cell, merges its row using Ex options, then splits it without losing text', () => {
    const { paraIdx, controlIdx } = edit('createTable', { ...start, row_count: 2, col_count: 2 }) as Control;
    const table = { section_idx: 0, parent_para_idx: paraIdx, control_idx: controlIdx };
    const cell = { ...table, cell_idx: 0 };
    const position = { ...cell, cell_para_idx: 0, char_offset: 0 };
    edit('insertTextInCell', { ...position, text: '합계' });
    edit('mergeTableCellsEx', { options_json: {
      sectionIdx: 0, parentParaIdx: paraIdx, controlIdx, startRow: 0, startCol: 0, endRow: 0, endCol: 1,
    } });
    expect(query('getCellInfo', cell)).toMatchObject({ rowSpan: 1, colSpan: 2 });
    expect(query('getTableDimensions', table)).toMatchObject({ cellCount: 3 });
    edit('splitTableCell', { ...table, row: 0, col: 0 });
    expect(query('getTableDimensions', table)).toMatchObject({ cellCount: 4 });
    expect(query('getTextInCell', { ...position, count: 2 })).toBe('합계');
  });

  it('applies styling only to the targeted character run', () => {
    edit('insertText', { ...start, text: '가나다라' });
    const target = { sec_idx: 0, para_idx: 0 };
    edit('applyCharFormat', { ...target, start_offset: 0, end_offset: 2,
      props_json: { bold: true, italic: true, fontSize: 1600 } });
    expect(query('getCharPropertiesAt', { ...target, char_offset: 1 }))
      .toMatchObject({ bold: true, italic: true, fontSize: 1600 });
    expect(query('getCharPropertiesAt', { ...target, char_offset: 3 })).toMatchObject({ bold: false, italic: false });
  });

  it('reads back a body equation using signed cell sentinels and updates its script', () => {
    const { paraIdx, controlIdx } = edit('insertEquation', {
      ...start, script: 'x+1', font_size: 1200, color: 0,
    }) as Control;
    const equation = { section_idx: 0, parent_para_idx: paraIdx, control_idx: controlIdx, cell_idx: -1, cell_para_idx: -1 };
    expect(query('getEquationProperties', equation)).toMatchObject({ script: 'x+1', fontSize: 1200 });
    edit('setEquationProperties', { ...equation, props_json: { script: 'y+2' } });
    expect(query('getEquationProperties', equation)).toMatchObject({ script: 'y+2' });
  });

  it('returns the exact PNG bytes and MIME type for a body picture', () => {
    const png = readFileSync(new URL('./fixtures/clipboard-image.png', import.meta.url));
    const image_data = btoa(String.fromCharCode(...png));
    const { paraIdx, controlIdx } = edit('insertPicture', {
      ...start, cell_path_json: '', image_data, width: 24000, height: 12000,
      natural_width_px: 320, natural_height_px: 160, extension: 'png', description: '그림',
    }) as Control;
    const picture = { section_idx: 0, para_idx: paraIdx, cell_path_json: '', control_idx: controlIdx };
    expect(query('getControlImageMime', picture)).toBe('image/png');
    expect(query('getControlImageData', picture)).toBe(image_data);
  });

  it('changes the left margin without changing the page size', () => {
    const section = { section_idx: 0 };
    const page = query('getPageDef', section) as { marginLeft: number; width: number; height: number };
    const marginLeft = page.marginLeft + 100;
    edit('setPageDef', { ...section, json: { ...page, marginLeft } });
    expect(query('getPageDef', section)).toMatchObject({ marginLeft, width: page.width, height: page.height });
  });

  it('reads a footnote edited independently from the body', () => {
    const { paraIdx, controlIdx } = edit('insertFootnote', start) as Control;
    const note = { section_idx: 0, para_idx: paraIdx, control_idx: controlIdx };
    const { texts } = query('getFootnoteInfo', note) as { texts: string[] };
    edit('insertTextInFootnote', { ...note, fn_para_idx: 0, char_offset: 0, text: '참고' });
    expect(query('getFootnoteInfo', note)).toMatchObject({ number: 1, texts: ['참고' + texts[0]] });
  });

  it('updates and removes a memo without deleting the annotated text', () => {
    edit('insertText', { ...start, text: '원문' });
    const { id } = edit('insertMemo', { section_idx: 0, para_idx: 0, start_char_idx: 0, end_char_idx: 2,
      json: { author: '검토자', text: '확인 전' } }) as { id: number };
    edit('setMemoText', { id, text: '확인 완료' });
    expect(query('getMemoList')).toMatchObject([{ id, author: '검토자', text: '확인 완료' }]);
    edit('removeMemo', { id });
    expect(query('getMemoList')).toEqual([]);
    expect(query('getTextRange', { ...start, count: 2 })).toBe('원문');
  });
});
