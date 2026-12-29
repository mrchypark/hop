import { describe, expect, it } from 'vitest';
import { HwpDocument } from '../../vendor/rhwp-core/rhwp.js';
import declarations from '../../vendor/rhwp-core/rhwp.d.ts?raw';
import edits from './mcp-catalog-data/edits.json';
import queries from './mcp-catalog-data/queries.json';
import exclusions from './mcp-catalog-data/exclusions.json';
import { findOperation, listOperations, type OperationSpec } from './mcp-catalog';

const excluded = Object.values(exclusions).flat();

// Keep the entire class body after removing docs, not just lines matching
// known operations: a new member or an unfamiliar declaration must fail parity.
const vendorSignatures = declarations
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('export class HwpDocument {')[1].split('}')[0]
  .split(/\r?\n/).map(line => line.trim()).filter(Boolean);

function signature(spec: OperationSpec) {
  const args = spec.parameters.map(p => `${p.name}${p.optional ? '?' : ''}: ${p.type}`);
  return `${spec.name}(${args.join(', ')}): ${spec.returns};`;
}

function allOperations(filter = '', limit = 100) {
  const result: OperationSpec[] = [];
  let offset = 0;
  for (;;) {
    const page = listOperations({ filter, offset, limit });
    expect(page.operations.length).toBeLessThanOrEqual(limit);
    result.push(...page.operations);
    if (page.nextOffset === null) {
      expect(result).toHaveLength(page.total);
      return result;
    }
    expect(page.nextOffset).toBe(offset + limit);
    expect(page.nextOffset).toBeLessThan(page.total);
    offset = page.nextOffset;
  }
}

describe('live HwpDocument allowlist', () => {
  it('accounts for every vendor declaration exactly once, including excluded signatures', () => {
    const listed = allOperations();
    expect(listed).toHaveLength(queries.length + edits.length);
    expect([...listed.map(signature), ...excluded].sort()).toEqual([...vendorSignatures].sort());
    for (const [reason, signatures] of Object.entries(exclusions)) {
      expect(reason.trim()).not.toBe('');
      expect(signatures.length).toBeGreaterThan(0);
      for (const declaration of signatures) {
        const name = declaration.replace(/^static /, '').split('(')[0];
        expect(findOperation(name), declaration).toBeUndefined();
      }
    }
  });

  it('checks each included and excluded member against the actual wasm-bindgen class', () => {
    for (const declaration of [...allOperations().map(signature), ...excluded]) {
      const isStatic = declaration.startsWith('static ');
      const [name, args] = declaration.replace(/^static /, '').split(/[()]/);
      const owner = isStatic ? HwpDocument : HwpDocument.prototype;
      const key = name === '[Symbol.dispose]' ? Object.getOwnPropertyDescriptor(Symbol, 'dispose')?.value : name;
      const member = Object.getOwnPropertyDescriptor(owner, key)?.value;
      expect(typeof member, declaration).toBe('function');
      expect(member.length, declaration).toBe(args ? args.split(', ').length : 0);
    }
  });

  it('exposes only exact allowlisted instance names, never object or generated internals', () => {
    const denied = [
      ...Object.getOwnPropertyNames(Object.prototype),
      'prototype', '__destroy_into_raw', '__wrap', 'SearchText', 'searchText ', 'getDocumentInfo.call',
    ];
    for (const name of denied) expect(findOperation(name), name).toBeUndefined();
    for (const operation of allOperations()) {
      expect(findOperation(operation.name)).toEqual(operation);
      expect(operation.description.trim(), operation.name).not.toBe('');
      expect(Object.isFrozen(operation)).toBe(true);
      expect(Object.isFrozen(operation.parameters)).toBe(true);
      expect(operation.parameters.every(Object.isFrozen)).toBe(true);
    }
  });

  it('separates queries from writes even for conditional mutation and dry-run options', () => {
    const listed = allOperations();
    expect(listed.filter(op => op.mode === 'query')).toHaveLength(194);
    expect(listed.filter(op => op.mode === 'edit')).toHaveLength(213);
    for (const name of [
      'searchText', 'getPageText', 'getTextRange', 'getFieldList', 'getChartData', 'getTableDimensions',
      'getControlImageData', 'renderPageSvg', 'renderPageHtml', 'exportHwp', 'exportHwpxWithReport',
      'exportHwpWithPassword', 'exportHwpWithPasswordAndReport',
      'exportHwpxWithPassword', 'exportHwpxWithPasswordAndReport',
    ]) expect(findOperation(name)?.mode, name).toBe('query');
    for (const name of [
      'insertText', 'createTable', 'setFieldValue', 'setChartData', 'insertPicture', 'applyCharFormat',
      'applyTemplateOperation', 'evaluateTableFormula', 'evaluateTableFormulaEx', 'ensureDefaultBullet',
      'findOrCreateFontId', 'findOrCreateFontIdForLang',
    ]) expect(findOperation(name)?.mode, name).toBe('edit');
  });

  it('pages the filtered names in stable order without matching descriptions or types', () => {
    const names = allOperations('', 40).map(op => op.name);
    expect(names).toEqual([...new Set(names)].sort());
    expect(allOperations('TaBlE', 3).map(op => op.name)).toEqual(names.filter(n => /table/i.test(n)));
    expect(allOperations('Uint8Array')).toEqual([]);
    expect(listOperations({ filter: 'search', offset: 2, limit: 2 }))
      .toEqual({ total: 2, nextOffset: null, operations: [] });
    expect(listOperations({ filter: '', offset: 0xffffffff, limit: 100 }))
      .toEqual({ total: names.length, nextOffset: null, operations: [] });
  });
});
