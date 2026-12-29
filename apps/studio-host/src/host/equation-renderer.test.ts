import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import init from '../../vendor/rhwp-core/rhwp.js';
import { WasmBridge } from '../upstream/core';
import { paintWithEquationFallback } from '../upstream/equation-canvas';
import * as loader from '../core/font-loader';

const { readFileSync } = await vi.importActual<{ readFileSync: (path: URL) => Uint8Array }>('node:fs');
beforeAll(async () => {
  await init({ module_or_path: readFileSync(new URL('../../vendor/rhwp-core/rhwp_bg.wasm', import.meta.url)) });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

class RecordingContext {
  private face = '';
  private stack: string[] = [];
  readonly calls: { text: string; font: string }[] = [];
  get font() { return this.face; }
  set font(value: string) { this.face = value; }
  save() { this.stack.push(this.face); }
  restore() { this.face = this.stack.pop()!; }
  getTransform() { return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }; }
  measureText() { return { width: 8 }; }
  fillText(text: string, _x: number, _y: number) { this.calls.push({ text, font: this.face }); }
}

// Keep the actual WASM page paint; only unrelated Canvas path operations are no-ops.
function recordingCanvas() {
  vi.stubGlobal('CanvasRenderingContext2D', RecordingContext);
  const ctx = new Proxy(new RecordingContext(), {
    get: (target, key, receiver) => Reflect.get(target, key, receiver) ?? (() => {}),
  });
  const canvas = { getContext: () => ctx } as unknown as HTMLCanvasElement;
  return { ctx, canvas };
}

describe('page equation rendering', () => {
  it('decodes the private glyphs emitted by the bundled WASM and retains superscript sizes', () => {
    const { ctx, canvas } = recordingCanvas();
    const wasm = new WasmBridge();
    wasm.createNewDocument();
    try {
      expect(wasm.insertEquation(0, 0, 0, 'a^2 + b^2 = c^2', 1400, 0).ok).toBe(true);
      wasm.renderPageToCanvasFiltered(0, canvas, 1, 'flow');
      const math = ctx.calls.filter(c => c.font.includes('Latin Modern Math'));
      expect(math.map(c => c.text).join('')).toBe('𝑎2+𝑏2=𝑐2');
      expect(parseFloat(math[1].font)).toBeLessThan(parseFloat(math[0].font));
    } finally { wasm.releaseDocument(); }
  });

  it('leaves original faces, ordinary PUA and unrecognized slots untouched', () => {
    vi.spyOn(loader, 'getDetectedOSFonts').mockReturnValue(new Set(['HYhwpeq']));
    const { ctx, canvas } = recordingCanvas();
    paintWithEquationFallback(canvas, () => {
      ctx.font = '12.00px HyhwpEQ';
      ctx.fillText('\ue0e5', 0, 0);
      ctx.font = '12.00px Other';
      ctx.fillText('\ue0e5', 0, 0);
      ctx.font = '12.00px HancomEQN';
      ctx.fillText('\ue0e5', 10, 0);
      ctx.fillText('\ue0ff', 0, 0);
      ctx.fillText('\ue09d', 0, 0);
    });
    expect(ctx.calls.map(c => c.text)).toEqual(['\ue0e5', '\ue0e5', '\ue0e5', '\ue0ff', 'α']);
  });

  it('keeps the renderer confined to one canvas, even after a failed paint', () => {
    const { ctx, canvas } = recordingCanvas();
    const other = new RecordingContext();
    expect(() => paintWithEquationFallback(canvas, () => {
      ctx.font = other.font = '18.00px HyhwpEQ';
      ctx.fillText('\ue000', 0, 0);
      ctx.fillText('\ue03d', 0, 0);
      ctx.fillText('\ue0ec', 0, 0);
      other.fillText('\ue000', 0, 0);
      throw new Error('paint failed');
    })).toThrow('paint failed');
    expect(ctx.calls.map(c => c.text)).toEqual(['A', '0', 'ℎ']);
    expect(other.calls[0].text).toBe('\ue000');
    expect(Object.hasOwn(ctx, 'fillText')).toBe(false);
    expect(Object.hasOwn(ctx, 'font')).toBe(false);
    expect(ctx.font).toBe('18.00px HyhwpEQ');
  });
});
