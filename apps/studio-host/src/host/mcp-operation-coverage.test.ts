import { expect, it, vi } from 'vitest';
import type { WasmBridge } from '@/upstream/core';
import { listOperations, type OperationSpec } from './mcp-catalog';
import { prepareOperation } from './mcp-operation';
import { McpRequestError } from './mcp-request';

// Adapter contract only. The engine suite uses actual documents and asserts effects.
const operations: OperationSpec[] = [];
for (let offset: number | null = 0; offset !== null;) {
  const page = listOperations({ filter: '', offset, limit: 100 });
  operations.push(...page.operations);
  offset = page.nextOffset;
}

const path = [{ controlIndex: 0, cellIndex: 0, cellParaIndex: 0 }];
const optionValues: Record<string, unknown> = {
  path: JSON.stringify(path), target: { section: 0, para: 0, cellPath: [] }, bookmark: 'a',
  props: { bold: true }, value: { text: 'a' }, text: 'a', formula: '=A1+1', html: '<b>a</b>',
  kind: 'footnote', start: 0, startCol: 0, delta: -1, preferredX: 1.5, nRows: 2, mCols: 2,
};

function optionsFor({ name, options }: OperationSpec) {
  if (name === 'createMasterPage') return { applyTo: 0 };
  if (name === 'createTableInCellByPath') return { rowCount: 2, colCount: 2 };
  if (name === 'applyTemplateOperation') return { operation: { action: 'fill_template', request: {
    scope: { sectionIndex: 0, start: 0, end: 1 }, bindings: [], record: {},
  } }, dryRun: true };
  if (!options) throw new Error('Missing options fixture: ' + name);
  const keys = options.exactlyOneOf ? [...options.required, 'bookmark'] : options.required;
  return Object.fromEntries(keys.map(key => [key, optionValues[key] ?? 1]));
}

function sample(spec: OperationSpec, i: number, trueAt: number): [unknown, unknown] {
  const { name, type } = spec.parameters[i];
  if (type.startsWith('Uint8Array')) return ['AP8=', new Uint8Array([0, 255])];
  if (/(^|_)json$/.test(name)) {
    const json = name === 'options_json' ? optionsFor(spec) : name.endsWith('path_json') ? path : { field: name };
    return [json, JSON.stringify(json)];
  }
  const value = type.startsWith('boolean') ? i === trueAt
    : type.startsWith('string') ? 'sample-' + name
    : spec.name === 'setColumnDef' ? [3, 4, 2, 1, 5][i] : i + 1;
  return [value, value];
}

function result(type: string) {
  switch (type) {
    case 'DocumentExport': return { hasBytes: () => false, contentLoss: () => '[]', free: () => {} };
    case 'Uint8Array': return new Uint8Array([1]);
    case 'number': return 1;
    case 'boolean': return true;
    case 'string': return '{"ok":true}';
  }
}

it('covers all 407 distinct operations', () => {
  expect(operations).toHaveLength(407);
  expect(new Set(operations.map(op => op.name)).size).toBe(407);
});

it.each(operations)('binds $mode $name only in its declared mode and argument order', spec => {
  // Rotate a single true value so even adjacent boolean arguments are distinguishable.
  const flags = spec.parameters.flatMap((p, i) => p.type.startsWith('boolean') ? [i] : []);
  for (const flag of flags.length ? flags : [-1]) {
    const samples = spec.parameters.map((_, i) => sample(spec, i, flag));
    const params = Object.fromEntries(spec.parameters.map((p, i) => [p.name, samples[i][0]]).reverse());
    const call = { operation: spec.name, params };
    expect(() => prepareOperation(call, spec.mode === 'edit' ? 'query' : 'edit')).toThrow(McpRequestError);

    const method = vi.fn(() => result(spec.returns));
    const doc = { searchAllText: () => '[]', [spec.name]: method };
    const wasm = { borrowDocumentHandle: () => doc } as unknown as WasmBridge;
    prepareOperation(call, spec.mode)(wasm);
    expect(method.mock.calls).toEqual([samples.map(([, expected]) => expected)]);
    expect(method.mock.contexts[0]).toBe(doc);
  }
});
