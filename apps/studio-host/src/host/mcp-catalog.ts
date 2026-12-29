import queries from './mcp-catalog-data/queries.json';
import edits from './mcp-catalog-data/edits.json';
import { describeOperationOptions, type OperationOptions } from './mcp-options';
import type { OperationList } from './mcp-request';

export type OperationSpec = {
  name: string;
  mode: 'query' | 'edit';
  parameters: { name: string; type: string; optional?: boolean }[];
  options?: OperationOptions;
  returns: string;
  description: string;
};

// These files are the allowlist, not overrides on top of reflection. On a vendor
// update, review each signature against rhwp.d.ts and record omissions in
// exclusions.json (test only). An operation that *can* mutate is always an edit,
// including evaluateTableFormula with write_result and template dry runs.
const catalog = new Map<string, OperationSpec>();
function register(mode: OperationSpec['mode'], rows: Omit<OperationSpec, 'mode'>[]) {
  for (const row of rows) {
    // Discovery and dispatch share the same entries. Neither caller should be
    // able to change the method name, mode or arguments used by the other.
    for (const parameter of row.parameters) Object.freeze(parameter);
    Object.freeze(row.parameters);
    const options = describeOperationOptions(row.name);
    catalog.set(row.name, Object.freeze({ ...row, mode, ...(options && { options }) }));
  }
}
register('query', queries);
register('edit', edits);

// Stable code-unit order, independent of OS locale and declaration order.
const ordered = [...catalog.values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

export function findOperation(name: string): OperationSpec | undefined {
  return catalog.get(name);
}

// The request parser validates pagination before dispatch. No document or
// WASM instance is required on the home screen.
export function listOperations({ filter, offset, limit }: OperationList) {
  const needle = filter.toLowerCase();
  const matches = needle ? ordered.filter(op => op.name.toLowerCase().includes(needle)) : ordered;
  const operations = matches.slice(offset, offset + limit);
  const end = offset + operations.length;
  return { total: matches.length, nextOffset: end < matches.length ? end : null, operations };
}
