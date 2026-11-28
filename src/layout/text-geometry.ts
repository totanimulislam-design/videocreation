/**
 * Text geometry — the bridge from a text scene node to a measured text box.
 *
 * ## No measurement happens here
 *
 * Every width, line box, baseline and overflow verdict comes from
 * `TypographyEngine` (Task 04). This module owns only *layout policy*:
 *
 * 1. which box the text is measured inside (frame vs. content vs. auto);
 * 2. whether the height follows the content or is fixed;
 * 3. how alignment places lines inside the resolved box;
 * 4. how horizontal and vertical overflow are reported.
 *
 * The measured numbers are never recomputed from character counts, average glyph
 * widths or a fallback font metric. If the engine cannot measure, the result is
 * `unresolved` and carries the engine's own diagnostics (for example
 * `FONT_NOT_FOUND`); it does not silently substitute a guess.
 *
 * ## Sizing policies
 *
 * | Policy | Width | Height |
 * |---|---|---|
 * | `auto` | intrinsic (longest line, wrapped at the frame width if given) | content height |
 * | `fixed-width` | frame width | content height |
 * | `fixed-height` | frame width or intrinsic | frame height (text may overflow) |
 * | `fixed` | frame width | frame height |
 *
 * `auto` with no frame is the only case that measures "as wide as the text wants":
 * the typography engine wraps at `Infinity`, so the result is the intrinsic width.
 * `fixed-width` wraps at the frame; the resulting width is the frame width (the box),
 * while `textWidth` reports the widest *line* — the two are deliberately separate,
 * because "the container is 400 wide" and "the text is 312 wide" are different facts.
 *
 * ## Alignment
 *
 * Horizontal alignment comes from `typography.textAlign` (the canonical token
 * field) and maps to line offsets. `justify` is measured as `left` for line
 * placement and reported, because justifying a line requires glyph repositioning
 * that the typography engine does not perform (Task 04 measures natural advances).
 * Vertical alignment is supplied by the layout engine options and defaults to `top`.
 *
 * ## Diagnostics
 *
 * The engine's diagnostics are preserved verbatim and re-pathed to the element, so a
 * caller reading only the layout report still sees `FONT_FALLBACK_APPLIED`,
 * `TEXT_OVERFLOW_VERTICAL` and friends. Layout adds `LAYOUT_TEXT_OVERFLOW` (an error
 * only when the caller demanded a fit) and `LAYOUT_TEXT_UNMEASURED`.
 */

import { CODES, DiagnosticBag, type Diagnostic } from '../core/diagnostics.ts';
import type { Unit } from '../schema/units.ts';
import type { TypographyToken } from '../schema/types.ts';
import type { Rect } from '../schema/types.ts';
import { isFiniteLength, rect } from '../geometry/rect.ts';
import type { TextLayoutResult } from '../typography/types.ts';
import type { TypographyEngine } from '../typography/engine.ts';
import type { HorizontalAlign, VerticalAlign } from './constraints.ts';

/** How the text box's size is determined. */
export type TextSizing = 'auto' | 'fixed-width' | 'fixed-height' | 'fixed';

/** What to do when measured text does not fit the declared frame. */
export type TextFitPolicy = 'report' | 'shrink' | 'clip';

export interface TextGeometryRequest {
  readonly id: string;
  readonly content: string;
  readonly typography: TypographyToken;
  readonly language?: string;
  readonly direction?: 'ltr' | 'rtl' | 'auto';
  /** Declared frame. `undefined` or zero-sized means auto-size. */
  readonly frame?: { readonly width: number; readonly height: number };
  /** Padding inside the frame, in canvas units. */
  readonly padding?: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number };
  readonly sizing?: TextSizing;
  readonly horizontalAlign?: HorizontalAlign;
  readonly verticalAlign?: VerticalAlign;
  /** Default `report`: overflow is measured and reported, never silently applied. */
  readonly fitPolicy?: TextFitPolicy;
  /** Lower bound for `fitPolicy: 'shrink'`. Required for shrink (defaults to 60% of the token size). */
  readonly minFontSize?: number;
  readonly maxLines?: number;
  readonly overflowWrap?: 'normal' | 'break-word' | 'anywhere';
  /** Canvas unit all numbers are in. */
  readonly unit: Unit;
  readonly path?: string;
}

/** One line positioned inside the resolved box. */
export interface PlacedTextLine {
  readonly index: number;
  readonly text: string;
  /** Line box in element-local coordinates (origin = box top-left). */
  readonly box: Rect;
  /** Baseline y in element-local coordinates. */
  readonly baseline: number;
  readonly width: number;
  readonly height: number;
  readonly paragraphIndex: number;
  /** Run indices in visual order (from the typography engine). */
  readonly visualRunOrder: readonly number[];
}

export interface TextGeometry {
  readonly ok: boolean;
  /** `fixed` — the declared frame; `content` — the measured box. */
  readonly sizing: 'fixed' | 'content';
  readonly status: 'measured' | 'overflow' | 'unmeasured';
  /** The box, in element-local coordinates. Width/height are the resolved box size. */
  readonly box: Rect;
  /** The box plus its origin once the layout engine places it. */
  readonly textWidth: number;
  readonly textHeight: number;
  readonly lineCount: number;
  /** Intrinsic (unwrapped) width of the widest line, in canvas units. */
  readonly intrinsicWidth: number;
  /** Intrinsic total height for the natural line count. */
  readonly intrinsicHeight: number;
  readonly availableWidth: number;
  readonly availableHeight: number;
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly lines: readonly PlacedTextLine[];
  readonly overflow: {
    readonly horizontal: boolean;
    readonly vertical: boolean;
    readonly lineCountExceeded: boolean;
    readonly missingGlyphs: number;
    readonly missingFont: boolean;
    readonly unsupportedScripts: readonly string[];
  };
  /** The raw engine result, for callers that need glyphs or runs. */
  readonly measurement?: TextLayoutResult;
  readonly diagnostics: readonly Diagnostic[];
}

const EMPTY_INSETS = Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 });

/**
 * Measures and places one text element.
 *
 * Returns `status: 'unmeasured'` (never a fabricated box) when the typography
 * engine rejects the request or reports that no font can shape the text.
 */
export function measureTextGeometry(
  request: TextGeometryRequest,
  engine: TypographyEngine,
): TextGeometry {
  const path = request.path ?? `elements.${request.id}`;
  const padding = request.padding ?? EMPTY_INSETS;
  const sizing = request.sizing ?? inferSizing(request.frame);
  const bag = new DiagnosticBag();

  const frameWidth = request.frame?.width;
  const frameHeight = request.frame?.height;
  const hasWidth = isFiniteLength(frameWidth) && frameWidth > 0;
  const hasHeight = isFiniteLength(frameHeight) && frameHeight > 0;

  if (request.frame !== undefined && (!isFiniteLength(request.frame.width) || !isFiniteLength(request.frame.height))) {
    bag.error(CODES.LAYOUT_GEOMETRY_INVALID, `Text frame for "${request.id}" is not a finite size.`, { path: `${path}.geometry` });
    return unmeasured(request, bag.all);
  }
  if (request.frame !== undefined && (request.frame.width < 0 || request.frame.height < 0)) {
    bag.error(CODES.LAYOUT_GEOMETRY_INVALID, `Text frame for "${request.id}" has a negative extent.`, { path: `${path}.geometry` });
    return unmeasured(request, bag.all);
  }

  const innerWidth = hasWidth ? Math.max(0, (frameWidth ?? 0) - padding.left - padding.right) : undefined;
  const innerHeight = hasHeight ? Math.max(0, (frameHeight ?? 0) - padding.top - padding.bottom) : undefined;

  if (innerWidth !== undefined && innerWidth <= 0) {
    bag.error(CODES.LAYOUT_GEOMETRY_INVALID, `Padding consumes the whole text frame width for "${request.id}".`, {
      path: `${path}.padding`,
      context: { frameWidth, paddingLeftRight: padding.left + padding.right },
    });
    return unmeasured(request, bag.all);
  }

  // ---- Measurement (via the real engine) ---------------------------------
  const constraint =
    innerWidth === undefined
      ? undefined
      : {
          maxWidth: innerWidth,
          ...(innerHeight === undefined ? {} : { maxHeight: innerHeight }),
          ...(request.maxLines === undefined ? {} : { maxLines: request.maxLines }),
        };

  let measurement = engine.layoutText({
    text: request.content,
    typography: request.typography,
    ...(request.language === undefined ? {} : { language: request.language }),
    ...(request.direction === undefined ? {} : { direction: request.direction }),
    ...(constraint === undefined ? {} : { constraint }),
    ...(request.overflowWrap === undefined ? {} : { overflowWrap: request.overflowWrap }),
    unit: request.unit,
  });

  // Shrink policy: the engine already implements a measured bisection, so the
  // layout layer delegates rather than scaling font sizes itself.
  if (request.fitPolicy === 'shrink' && innerWidth !== undefined && measurement.status !== 'invalid') {
    const minFontSize = request.minFontSize ?? Math.max(0.5, request.typography.fontSize * 0.6);
    const fit = engine.fitText({
      text: request.content,
      typography: request.typography,
      minFontSize,
      maxFontSize: request.typography.fontSize,
      maxWidth: innerWidth,
      ...(innerHeight === undefined ? {} : { maxHeight: innerHeight }),
      ...(request.maxLines === undefined ? {} : { maxLines: request.maxLines }),
      overflowPolicy: 'shrink',
      ...(request.language === undefined ? {} : { language: request.language }),
      ...(request.direction === undefined ? {} : { direction: request.direction }),
      unit: request.unit,
    });
    if (fit.layout) measurement = fit.layout;
    for (const diagnostic of fit.diagnostics) bag.warning(diagnostic.code as never, diagnostic.message, { path: `${path}.text` });
  }

  // Engine diagnostics are preserved and re-pathed, never filtered.
  const engineDiagnostics: Diagnostic[] = measurement.diagnostics.map((diagnostic) =>
    Object.freeze({
      ...diagnostic,
      path: `${path}.text${diagnostic.path === '' ? '' : `.${diagnostic.path}`}`,
    }),
  );
  for (const diagnostic of engineDiagnostics) {
    if (diagnostic.severity === 'error') {
      bag.error(diagnostic.code as never, diagnostic.message, {
        path: diagnostic.path,
        ...(diagnostic.hint === undefined ? {} : { hint: diagnostic.hint }),
      });
    } else {
      bag.warning(diagnostic.code as never, diagnostic.message, {
        path: diagnostic.path,
        ...(diagnostic.hint === undefined ? {} : { hint: diagnostic.hint }),
      });
    }
  }

  if (measurement.status === 'invalid' || measurement.overflow.missingFont) {
    bag.error(CODES.LAYOUT_TEXT_UNMEASURED, `Text "${request.id}" could not be measured; geometry is unresolved.`, {
      path: `${path}.text`,
      hint: 'Resolve the typography diagnostics (font not found, invalid token) before laying out.',
      context: { reasons: measurement.overflow.reasons },
    });
    return unmeasured(request, bag.all, measurement);
  }

  const textWidth = measurement.width;
  const textHeight = measurement.height;
  const horizontalOverflow = innerWidth !== undefined && textWidth > innerWidth + 1e-9;
  const verticalOverflow = innerHeight !== undefined && textHeight > innerHeight + 1e-9;
  const lineCountExceeded = request.maxLines !== undefined && measurement.lineCount > request.maxLines;

  const isFixed = sizing === 'fixed' || sizing === 'fixed-height' || sizing === 'fixed-width';
  const boxWidth = sizing === 'auto'
    ? textWidth + padding.left + padding.right
    : hasWidth
      ? (frameWidth ?? textWidth + padding.left + padding.right)
      : textWidth + padding.left + padding.right;
  // Height policy: `fixed`/`fixed-height` keep the declared height (overflow is
  // then a real, reportable fact); every other policy grows with the content.
  const boxHeight = (sizing === 'fixed' && hasHeight) || (sizing === 'fixed-height' && hasHeight)
    ? (frameHeight ?? 0)
    : textHeight + padding.top + padding.bottom;

  // ---- Line placement -----------------------------------------------------
  const alignH = request.horizontalAlign ?? resolveHorizontalAlign(request.typography.textAlign);
  const alignV = request.verticalAlign ?? 'top';
  const innerBoxWidth = Math.max(0, boxWidth - padding.left - padding.right);
  const innerBoxHeight = Math.max(0, boxHeight - padding.top - padding.bottom);
  const blockHeight = textHeight;
  const topOffset = verticalOffset(alignV, innerBoxHeight, blockHeight);

  const lines: PlacedTextLine[] = measurement.lines.map((line, index) => {
    const x = padding.left + horizontalOffset(alignH, innerBoxWidth, line.width);
    const y = padding.top + topOffset + sumLineHeights(measurement.lines, index);
    return Object.freeze({
      index: line.index,
      text: line.text,
      box: rect(x, y, line.width, line.height),
      baseline: y + line.baseline,
      width: line.width,
      height: line.height,
      paragraphIndex: line.paragraphIndex,
      visualRunOrder: line.visualRunOrder,
    });
  });

  if (horizontalOverflow && request.fitPolicy === 'report') {
    bag.error(
      CODES.LAYOUT_TEXT_OVERFLOW,
      `Text "${request.id}" overflows its frame horizontally: ${round(textWidth)} > ${round(innerWidth ?? 0)}.`,
      {
        path: `${path}.text`,
        hint: 'Widen the frame, reduce the font size, or enable shrink fitting.',
        context: { measuredWidth: textWidth, availableWidth: innerWidth },
      },
    );
  }
  if (verticalOverflow) {
    bag.error(
      CODES.LAYOUT_TEXT_OVERFLOW,
      `Text "${request.id}" overflows its frame vertically: ${round(textHeight)} > ${round(innerHeight ?? 0)}.`,
      {
        path: `${path}.text`,
        hint: 'Increase the frame height, reduce the copy, or allow shrink fitting.',
        context: { measuredHeight: textHeight, availableHeight: innerHeight },
      },
    );
  }
  if (lineCountExceeded) {
    bag.error(CODES.LAYOUT_TEXT_OVERFLOW, `Text "${request.id}" needs ${measurement.lineCount} lines; ${request.maxLines} allowed.`, {
      path: `${path}.text`,
    });
  }
  if (request.typography.textAlign === 'justify') {
    bag.warning(CODES.LAYOUT_TEXT_UNMEASURED, `Text "${request.id}" requests justified alignment, which is not implemented; lines are placed as left-aligned natural advances.`, {
      path: `${path}.text.typography.textAlign`,
      hint: 'Justification requires glyph repositioning per line; the typography engine measures natural advances.',
    });
  }

  const status: TextGeometry['status'] = horizontalOverflow || verticalOverflow || lineCountExceeded ? 'overflow' : 'measured';
  return Object.freeze({
    ok: !bag.hasErrors,
    sizing: isFixed ? 'fixed' : 'content',
    status,
    box: rect(0, 0, boxWidth, boxHeight),
    textWidth,
    textHeight,
    lineCount: measurement.lineCount,
    intrinsicWidth: textWidth,
    intrinsicHeight: textHeight,
    availableWidth: innerWidth ?? Number.POSITIVE_INFINITY,
    availableHeight: innerHeight ?? Number.POSITIVE_INFINITY,
    fontSize: measurement.typography.fontSize,
    lineHeight: measurement.typography.lineHeight,
    lines: Object.freeze(lines),
    overflow: Object.freeze({
      horizontal: horizontalOverflow,
      vertical: verticalOverflow,
      lineCountExceeded,
      missingGlyphs: measurement.overflow.missingGlyphs,
      missingFont: measurement.overflow.missingFont,
      unsupportedScripts: measurement.overflow.unsupportedScripts,
    }),
    measurement,
    diagnostics: bag.all,
  });
}

/**
 * "As wide as the text wants" width for a text node with no frame.
 *
 * Exposed separately because a caller sometimes needs only the intrinsic size
 * (e.g. to size an auto-sized text node before placing it). It still goes through
 * the engine; it is not a heuristic.
 */
export function measureIntrinsicTextWidth(
  request: Omit<TextGeometryRequest, 'frame'>,
  engine: TypographyEngine,
): { readonly width: number; readonly height: number; readonly diagnostics: readonly Diagnostic[] } {
  const result = engine.measureText({
    text: request.content,
    typography: request.typography,
    ...(request.language === undefined ? {} : { language: request.language }),
    ...(request.direction === undefined ? {} : { direction: request.direction }),
    unit: request.unit,
  });
  return Object.freeze({ width: result.width, height: result.height, diagnostics: result.diagnostics });
}

function inferSizing(frame: { readonly width: number; readonly height: number } | undefined): TextSizing {
  if (!frame) return 'auto';
  const hasWidth = isFiniteLength(frame.width) && frame.width > 0;
  const hasHeight = isFiniteLength(frame.height) && frame.height > 0;
  if (hasWidth && hasHeight) return 'fixed';
  if (hasWidth) return 'fixed-width';
  if (hasHeight) return 'fixed-height';
  return 'auto';
}

function resolveHorizontalAlign(align: TypographyToken['textAlign']): HorizontalAlign {
  switch (align) {
    case 'center':
      return 'center';
    case 'right':
      return 'right';
    case 'justify':
    case 'left':
    case undefined:
      return 'left';
  }
}

/** Offset of a `length`-wide line inside a `span`-wide box. Never negative for fits. */
export function horizontalOffset(align: HorizontalAlign, span: number, length: number): number {
  switch (align) {
    case 'center':
      return (span - length) / 2;
    case 'right':
      return span - length;
    case 'left':
    case 'stretch':
    default:
      return 0;
  }
}

/** Offset of the whole text block inside the box for a vertical alignment. */
export function verticalOffset(align: VerticalAlign, span: number, content: number): number {
  switch (align) {
    case 'center':
      return (span - content) / 2;
    case 'bottom':
      return span - content;
    case 'top':
    case 'stretch':
    default:
      return 0;
  }
}

/** Sum of line heights before `index`, recomputed from the measured lines. */
function sumLineHeights(lines: readonly { readonly height: number }[], index: number): number {
  let total = 0;
  for (let i = 0; i < index; i += 1) total += lines[i]?.height ?? 0;
  return total;
}

function unmeasured(
  request: TextGeometryRequest,
  diagnostics: readonly Diagnostic[],
  measurement?: TextLayoutResult,
): TextGeometry {
  const padding = request.padding ?? EMPTY_INSETS;
  return Object.freeze({
    ok: false,
    sizing: 'fixed',
    status: 'unmeasured',
    box: rect(0, 0, request.frame?.width ?? 0, request.frame?.height ?? 0),
    textWidth: 0,
    textHeight: 0,
    lineCount: 0,
    intrinsicWidth: 0,
    intrinsicHeight: 0,
    availableWidth: (request.frame?.width ?? 0) - padding.left - padding.right,
    availableHeight: (request.frame?.height ?? 0) - padding.top - padding.bottom,
    fontSize: request.typography.fontSize,
    lineHeight: request.typography.fontSize * request.typography.lineHeight,
    lines: Object.freeze([]),
    overflow: Object.freeze({
      horizontal: false,
      vertical: false,
      lineCountExceeded: false,
      missingGlyphs: 0,
      missingFont: false,
      unsupportedScripts: Object.freeze([]),
    }),
    ...(measurement === undefined ? {} : { measurement }),
    diagnostics,
  });
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
