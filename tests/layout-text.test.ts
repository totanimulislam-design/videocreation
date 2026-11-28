/**
 * Text geometry through the real typography engine.
 *
 * These tests prove the integration contract: every width and height the layout
 * engine reports for text equals what `TypographyEngine.layoutText` measured for the
 * same request. If the layout layer ever re-derived a size from a character count,
 * these tests would fail — the numbers would not match.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  calculateLayout,
  measureTextGeometry,
  type TextGeometry,
} from '../src/index.ts';
import { createCanvas, createDesignDocument, createDesignTokens, createGrid, createTypographyScale } from '../src/schema/factories.ts';
import type { DesignDocument, SceneNode } from '../src/schema/types.ts';
import { SCHEMA_VERSION } from '../src/schema/version.ts';
import { TYPOGRAPHY, createTestEngine } from './fixtures/fonts.ts';
import { createTypographyEngine } from '../src/typography/engine.ts';

const engine = await createTestEngine();
const close = (actual: number, expected: number, tolerance = 1e-9, label = ''): void =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label} expected ${expected}, got ${actual}`);

const codeOf = (diagnostics: readonly { code: string }[]): string[] => diagnostics.map((diagnostic) => diagnostic.code);

function measure(overrides: Partial<Parameters<typeof measureTextGeometry>[0]> = {}): TextGeometry {
  return measureTextGeometry(
    {
      id: 'text',
      content: 'Hello world',
      typography: TYPOGRAPHY.latin,
      unit: 'px',
      ...overrides,
    },
    engine,
  );
}

describe('text geometry uses the typography engine', () => {
  it('reports exactly the engine\'s intrinsic width for auto sizing', () => {
    const measured = engine.measureText({ text: 'Hello world', typography: TYPOGRAPHY.latin });
    const geometry = measure({ content: 'Hello world' });
    assert.equal(geometry.status, 'measured');
    close(geometry.textWidth, measured.width, 1e-9, 'text width');
    close(geometry.textHeight, measured.height, 1e-9, 'text height');
    assert.equal(geometry.lineCount, 1);
    // The box hugs the text when nothing constrains it.
    close(geometry.box.width, measured.width);
  });

  it('wraps at the frame width and reports the widest line, not the frame', () => {
    const text = 'The quick brown fox jumps over the lazy dog';
    const frameWidth = 300;
    const measured = engine.layoutText({
      text,
      typography: TYPOGRAPHY.latin,
      constraint: { maxWidth: frameWidth },
    });
    const geometry = measure({ content: text, frame: { width: frameWidth, height: 1000 } });
    assert.ok(geometry.lineCount > 1, 'the text must wrap at 300 units');
    assert.equal(geometry.lineCount, measured.lineCount);
    close(geometry.textWidth, measured.width);
    close(geometry.textHeight, measured.height);
    assert.equal(geometry.box.width, frameWidth, 'a fixed frame keeps its declared width');
    for (const line of geometry.lines) {
      // Every line box starts where alignment puts it and cannot exceed the frame.
      assert.ok(line.width <= frameWidth + 1e-9);
    }
  });

  it('grows the height with the content when only the width is fixed', () => {
    const short = measure({ content: 'One line', frame: { width: 400, height: 0 } });
    const long = measure({ content: 'One line that is long enough to wrap onto several lines at this width', frame: { width: 400, height: 0 } });
    assert.equal(short.lineCount, 1);
    assert.ok(long.lineCount > 1);
    assert.ok(long.box.height > short.box.height, 'content-sized height follows the line count');
    close(long.box.height, long.textHeight);
  });

  it('keeps a fixed height and reports vertical overflow instead of growing', () => {
    const text = 'Line one\nLine two\nLine three\nLine four\nLine five';
    const geometry = measure({ content: text, frame: { width: 400, height: 60 } });
    assert.equal(geometry.sizing, 'fixed');
    assert.equal(geometry.box.height, 60);
    assert.equal(geometry.overflow.vertical, true);
    assert.equal(geometry.status, 'overflow');
    assert.ok(codeOf(geometry.diagnostics).includes('LAYOUT_TEXT_OVERFLOW'));
    assert.ok(codeOf(geometry.diagnostics).includes('TEXT_OVERFLOW_VERTICAL'), 'the engine diagnostic is preserved');
  });

  it('reports horizontal overflow without fabricating a smaller box', () => {
    const geometry = measure({ content: 'UnbreakableWordThatIsVeryLong', frame: { width: 40, height: 200 } });
    assert.equal(geometry.overflow.horizontal, true);
    assert.ok(geometry.textWidth > 40);
    assert.equal(geometry.box.width, 40);
  });

  it('preserves per-line measurements and baselines', () => {
    const geometry = measure({ content: 'Alpha\nBeta\nGamma', frame: { width: 400, height: 1000 } });
    assert.equal(geometry.lineCount, 3);
    assert.deepEqual(geometry.lines.map((line) => line.text), ['Alpha', 'Beta', 'Gamma']);
    // Baselines increase monotonically and sit inside their line boxes.
    let previous = -Infinity;
    for (const line of geometry.lines) {
      assert.ok(line.baseline > previous);
      previous = line.baseline;
      assert.ok(line.baseline >= line.box.y - 1e-9);
      assert.ok(line.baseline <= line.box.y + line.box.height + 1e-9);
    }
  });

  it('places lines for centre and right alignment inside the frame', () => {
    const frame = { width: 400, height: 200 };
    const centre = measure({ content: 'Short', frame, typography: { ...TYPOGRAPHY.latin, textAlign: 'center' } });
    const right = measure({ content: 'Short', frame, typography: { ...TYPOGRAPHY.latin, textAlign: 'right' } });
    const left = measure({ content: 'Short', frame, typography: { ...TYPOGRAPHY.latin, textAlign: 'left' } });
    const width = left.lines[0]?.width ?? 0;
    assert.ok(width > 0 && width < 400);
    close(centre.lines[0]?.box.x ?? -1, (400 - width) / 2);
    close(right.lines[0]?.box.x ?? -1, 400 - width);
    close(left.lines[0]?.box.x ?? -1, 0);
  });

  it('offsets the whole block for vertical alignment', () => {
    const frame = { width: 400, height: 200 };
    const top = measure({ content: 'One line', frame, verticalAlign: 'top' });
    const middle = measure({ content: 'One line', frame, verticalAlign: 'center' });
    const bottomBlock = measure({ content: 'One line', frame, verticalAlign: 'bottom' });
    const content = top.textHeight;
    close(top.lines[0]?.box.y ?? -1, 0);
    close(middle.lines[0]?.box.y ?? -1, (200 - content) / 2);
    close(bottomBlock.lines[0]?.box.y ?? -1, 200 - content);
  });

  it('applies padding to the available width but not to the reported text width', () => {
    const padding = { top: 10, right: 20, bottom: 10, left: 20 };
    const padded = measure({ content: 'Hello world', frame: { width: 400, height: 100 }, padding });
    assert.equal(padded.availableWidth, 360);
    close(padded.lines[0]?.box.x ?? -1, 20, 1e-9, 'the first line starts after the left padding');
    assert.ok((padded.lines[0]?.box.width ?? 0) <= 360 + 1e-9);
  });

  it('shrinks the font to fit when asked, using the engine\'s measured bisection', () => {
    const content = 'A headline that will not fit at the requested size';
    const report = measure({
      content,
      frame: { width: 200, height: 300 },
      fitPolicy: 'shrink',
    });
    assert.ok(report.fontSize <= TYPOGRAPHY.latin.fontSize);
    assert.equal(report.fontSize, report.measurement?.typography.fontSize, 'the reported size is the measured size');
    assert.notEqual(report.status, 'unmeasured');
  });

  it('reports a missing typography engine as unmeasured, never as a guess', () => {
    const document = documentWith([textNode('headline', 'Hello')]);
    const report = calculateLayout(document);
    assert.equal(report.ok, false);
    const headline = report.report.elements.find((element) => element.id === 'headline');
    assert.ok(headline?.unresolved);
    assert.ok(codeOf(report.diagnostics).includes('LAYOUT_TEXT_UNMEASURED'));
  });

  it('propagates a font resolution failure instead of inventing geometry', async () => {
    // An engine with *no* fonts cannot shape anything, so measurement must fail
    // loudly. (With fonts registered, the engine's documented fallback would take
    // over instead — that path is covered by the existing typography tests.)
    const empty = await createTypographyEngine();
    const geometry = measureTextGeometry(
      {
        id: 'unmeasurable',
        content: 'ক',
        typography: TYPOGRAPHY.bengali,
        unit: 'px',
      },
      empty,
    );
    assert.equal(geometry.status, 'unmeasured');
    assert.equal(geometry.box.width, 0);
    assert.ok(codeOf(geometry.diagnostics).includes('LAYOUT_TEXT_UNMEASURED'));
    assert.ok(
      codeOf(geometry.diagnostics).includes('FONT_NOT_FOUND'),
      `the engine diagnostic must survive: got ${codeOf(geometry.diagnostics).join(', ')}`,
    );
  });

  it('reports an empty string as a zero-size measured block with a warning', () => {
    const geometry = measure({ content: '' });
    assert.equal(geometry.lineCount, 0);
    assert.equal(geometry.textWidth, 0);
    assert.ok(codeOf(geometry.diagnostics).includes('TEXT_CONTENT_EMPTY'));
  });

  it('flags justified text as not implemented rather than silently left-aligning', () => {
    const geometry = measure({ content: 'Some words here', frame: { width: 400, height: 100 }, typography: { ...TYPOGRAPHY.latin, textAlign: 'justify' } });
    assert.ok(codeOf(geometry.diagnostics).includes('LAYOUT_TEXT_UNMEASURED'));
  });
});

describe('multilingual text layout', () => {
  it('measures Bengali with the Bengali font and real conjuncts', () => {
    const content = 'ভর্তি চলছে ২০২৬';
    const measured = engine.measureText({ text: content, typography: TYPOGRAPHY.bengali, language: 'bn' });
    const geometry = measure({
      content,
      typography: TYPOGRAPHY.bengali,
      language: 'bn',
      frame: { width: 600, height: 200 },
    });
    assert.equal(geometry.status, 'measured');
    close(geometry.textWidth, measured.width, 1e-9, 'Bengali width');
    close(geometry.textHeight, measured.height, 1e-9, 'Bengali height');
    assert.equal(geometry.measurement?.baseDirection, 'ltr');
    assert.equal(geometry.measurement?.runs[0]?.font.family, 'Noto Sans Bengali');
  });

  it('wraps Bengali across lines without splitting a shaping cluster', () => {
    const content = 'ভর্তি চলছে শিক্ষার্থীদের জন্য নতুন ব্যাচ শুরু হচ্ছে জানুয়ারি মাসে';
    const geometry = measure({
      content,
      typography: TYPOGRAPHY.bengali,
      language: 'bn',
      frame: { width: 220, height: 400 },
    });
    assert.ok(geometry.lineCount > 1);
    for (const line of geometry.lines) {
      assert.ok(line.text.length > 0, 'no line is empty');
    }
    // Concatenating the lines (ignoring the break whitespace) reproduces the input.
    const joined = geometry.lines.map((line) => line.text).join(' ').replace(/\s+/g, ' ').trim();
    assert.equal(joined, content.replace(/\s+/g, ' ').trim());
  });

  it('lays out Arabic RTL text with the RTL base direction', () => {
    const content = 'التسجيل مفتوح الآن';
    const measured = engine.measureText({ text: content, typography: TYPOGRAPHY.arabic, language: 'ar' });
    const geometry = measure({
      content,
      typography: TYPOGRAPHY.arabic,
      language: 'ar',
      frame: { width: 600, height: 300 },
    });
    close(geometry.textWidth, measured.width, 1e-9, 'Arabic width');
    assert.equal(geometry.measurement?.baseDirection, 'rtl');
    assert.equal(geometry.measurement?.runs[0]?.font.family, 'Noto Sans Arabic');
    // The glyph sequence is shaped in visual order for the RTL run.
    assert.equal(geometry.measurement?.lines[0]?.visualRunOrder.length, geometry.measurement?.lines[0]?.runs.length);
  });

  it('right-aligns RTL text inside its frame when the token says so', () => {
    const geometry = measure({
      content: 'مرحبا',
      typography: { ...TYPOGRAPHY.arabic, textAlign: 'right' },
      language: 'ar',
      frame: { width: 400, height: 200 },
    });
    const line = geometry.lines[0];
    assert.ok(line);
    close(line.box.x + line.width, 400, 1e-9, 'the line ends at the frame\'s right edge');
  });

  it('lays out Urdu with a Nastaliq face and records the font', () => {
    const content = 'داخلہ جاری ہے';
    const measured = engine.measureText({ text: content, typography: TYPOGRAPHY.urdu, language: 'ur' });
    const geometry = measure({
      content,
      typography: TYPOGRAPHY.urdu,
      language: 'ur',
      frame: { width: 500, height: 400 },
    });
    close(geometry.textWidth, measured.width, 1e-9, 'Urdu width');
    assert.equal(geometry.measurement?.baseDirection, 'rtl');
    assert.equal(geometry.measurement?.runs[0]?.font.family, 'Noto Nastaliq Urdu');
  });

  it('lays out mixed-script text with one run per script', () => {
    const content = 'Admission Open ভর্তি চলছে';
    const geometry = measure({
      content,
      typography: TYPOGRAPHY.latin,
      frame: { width: 800, height: 300 },
    });
    const fonts = geometry.measurement?.runs.map((run) => run.font.family) ?? [];
    assert.ok(fonts.includes('Noto Sans'), 'latin covered by the latin face');
    assert.ok(fonts.includes('Noto Sans Bengali'), 'bengali covered by the bengali face');
    const scripts = new Set(geometry.measurement?.runs.map((run) => run.script));
    assert.ok(scripts.has('latin'));
    assert.ok(scripts.has('bengali'));
  });

  it('keeps measured widths stable across repeated calls (cache safety)', () => {
    const request = { content: 'ভর্তি চলছে', typography: TYPOGRAPHY.bengali, language: 'bn', frame: { width: 500, height: 200 } };
    const first = measure(request);
    const second = measure(request);
    assert.equal(first.textWidth, second.textWidth);
    assert.equal(first.textHeight, second.textHeight);
    assert.deepEqual(first.lines, second.lines);
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function textNode(id: string, content: string, overrides: Partial<SceneNode> = {}): SceneNode {
  return {
    id,
    type: 'text',
    name: id,
    transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
    geometry: { width: 400, height: 100 },
    text: { content, language: 'en', direction: 'ltr', typography: TYPOGRAPHY.latin },
    visible: true,
    locked: false,
    ...overrides,
  };
}

function documentWith(elements: readonly SceneNode[], canvas = { width: 1000, height: 1000 }): DesignDocument {
  return {
    id: 'layout-text-doc',
    name: 'Text layout fixture',
    schemaVersion: SCHEMA_VERSION,
    version: 1,
    metadata: { category: 'advertising_banner', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
    canvas: createCanvas({ width: canvas.width, height: canvas.height, unit: 'px' }),
    designTokens: createDesignTokens({ typography: createTypographyScale() }),
    artDirection: {
      style: 'swiss_minimal',
      mood: ['clear'],
      colorStrategy: 'monochrome_plus_accent',
      typographyStrategy: 'editorial',
      imageStrategy: 'photographic',
      shapeLanguage: 'rectilinear',
      visualDensity: 'minimal',
      complexity: 'low',
    },
    composition: {
      primaryPattern: 'P11',
      supportingPatterns: [],
      focalPoint: { x: 500, y: 300, strength: 0.8 },
      readingFlow: 'ltr',
      hierarchy: [{ contentId: 'headline', rank: 1, role: 'primary' }],
      zones: [],
      grid: createGrid({ columns: 12, gutter: 20, margin: { top: 40, right: 40, bottom: 40, left: 40 } }),
      constraints: { preserveContent: true, allowOverlap: true, allowedOverlapPairs: [] },
    },
    elements,
    assets: [],
    guides: [],
    settings: {},
  };
}
