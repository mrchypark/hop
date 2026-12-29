import { WasmBridge } from '@upstream/core/wasm-bridge';
import { setRawCanvasFont } from '@upstream/core/canvas-font-raw';
import { getDetectedOSFonts } from '../core/font-loader';

// Mirror rhwp 0.9.1 renderer/equation/hancom_glyphs.rs semantic_fallback_glyph.
// The native renderer decodes these private slots; the Canvas2D painter instead
// sends each slot to fillText at (0, 0) under its own position/shear transform.
const symbols = new Map<number, string>([
  [0xe042, '%'], [0xe044, '('], [0xe045, ')'], [0xe046, '−'], [0xe047, '='],
  [0xe048, '+'], [0xe04f, ':'], [0xe050, "'"], [0xe052, ','], [0xe055, '<'], [0xe056, '>'],
]);
const greek = 'ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩαβγδεζηθικλμνξοπρστυφχψω';

function decodeGlyph(text: string, family: string): string | undefined {
  if (text.length !== 1) return;
  const code = text.charCodeAt(0);
  // Capitals already have a shear, while lowercase slots are intrinsically italic.
  if (code >= 0xe000 && code <= 0xe019) return String.fromCharCode(65 + code - 0xe000);
  if (code >= 0xe0e5 && code <= 0xe0fe) {
    return code === 0xe0ec ? 'ℎ' : String.fromCodePoint(0x1d44e + code - 0xe0e5);
  }
  if (code >= 0xe034 && code <= 0xe03d) return '1234567890'[code - 0xe034];
  if (family === 'hancomeqn') {
    if (code === 0xe067) return '∑';
    if (code >= 0xe085 && code < 0xe085 + greek.length) return greek[code - 0xe085];
  }
  return symbols.get(code);
}

// Scope to this synchronous page paint, never the global canvas prototype.
// Capture the original font request before upstream substitutes a missing face.
export function paintWithEquationFallback(canvas: HTMLCanvasElement, paint: () => void): void {
  const ctx = canvas.getContext('2d');
  if (!ctx || !Object.isExtensible(ctx) || Object.hasOwn(ctx, 'font') || Object.hasOwn(ctx, 'fillText')) {
    return paint();
  }
  const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ctx), 'font');
  if (!descriptor?.set || !descriptor.get) return paint();
  const fill = ctx.fillText;
  let available: Set<string> | undefined;
  let fallback: { size: string; family: string } | undefined;
  Object.defineProperty(ctx, 'font', {
    configurable: true,
    get: descriptor.get,
    set(value: string) {
      descriptor.set!.call(ctx, value);
      fallback = undefined;
      const match = /^(\d+\.\d{2}px) (HyhwpEQ|HancomEQN)$/i.exec(value);
      if (!match) return;
      available ??= new Set(Array.from(getDetectedOSFonts(), name => name.toLowerCase()));
      const family = match[2].toLowerCase();
      if (!available.has(family)) fallback = { size: match[1], family };
    },
  });
  try {
    ctx.fillText = (text, x, y, ...width) => {
      if (fallback && x === 0 && y === 0) {
        const glyph = decodeGlyph(text, fallback.family);
        if (glyph) {
          ctx.save();
          try {
            setRawCanvasFont(ctx, `${fallback.size} "Latin Modern Math", serif`);
            return fill.call(ctx, glyph, x, y, ...width);
          } finally { ctx.restore(); }
        }
      }
      return fill.call(ctx, text, x, y, ...width);
    };
    paint();
  } finally {
    Reflect.deleteProperty(ctx, 'fillText');
    Reflect.deleteProperty(ctx, 'font');
  }
}

export class EquationCanvasBridge extends WasmBridge {
  override renderPageToCanvas(...args: Parameters<WasmBridge['renderPageToCanvas']>): void {
    paintWithEquationFallback(args[1], () => super.renderPageToCanvas(...args));
  }

  override renderPageToCanvasFiltered(...args: Parameters<WasmBridge['renderPageToCanvasFiltered']>): void {
    paintWithEquationFallback(args[1], () => super.renderPageToCanvasFiltered(...args));
  }

  override renderPagePatchToCanvasFiltered(...args: Parameters<WasmBridge['renderPagePatchToCanvasFiltered']>): void {
    paintWithEquationFallback(args[1], () => super.renderPagePatchToCanvasFiltered(...args));
  }
}
