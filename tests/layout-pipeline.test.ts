/**
 * End-to-end layout: the solving pipeline, groups inside documents, grid placement,
 * overrides, responsive adaptation, determinism and validation.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  calculateGrid,
  calculateLayout,
  gridGeometry,
  layoutExtent,
  solveLayout,
  validateLayout,
  type LayoutReport,
} from '../src/index.ts';
import { createCanvas, createDesignTokens, createGrid, createTypographyScale } from '../src/schema/factories.ts';
import { SCHEMA_VERSION } from '../src/schema/version.ts';
import type { DesignDocument, SceneNode } from '../src/schema/types.ts';
import { TYPOGRAPHY, createTestEngine } from './fixtures/fonts.ts';
import { validDesignPlan } from './fixtures/plans.ts';

const engine = await createTestEngine();
const codeOf = (diagnostics: readonly { code: string }[]): string[] => diagnostics.map((diagnostic) => diagnostic.code);
const close = (actual: number, expected: number, tolerance = 1e-9, label = ''): void =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label} expected ${expected}, got ${actual}`);

const shape = (id: string, width: number, height: number, x: number, y: number, extra: Partial<SceneNode> = {}): SceneNode => ({
  id,
  type: 'shape',
  name: id,
  transform: { x, y, scaleX: 1, scaleY: 1, rotation: 0 },
  geometry: { width, height, shape: 'rect' },
  visible: true,
  locked: false,
  ...extra,
});

const text = (id: string, content: string, frame: { width: number; height: number }, x: number, y: number, extra: Partial<SceneNode> = {}): SceneNode => ({
  id,
  type: 'text',
  name: id,
  transform: { x, y, scaleX: 1, scaleY: 1, rotation: 0 },
  geometry: frame,
  text: { content, language: 'en', direction: 'ltr', typography: TYPOGRAPHY.latin },
  visible: true,
  locked: false,
  ...extra,
});

function doc(elements: readonly SceneNode[], overrides: Partial<DesignDocument> = {}): DesignDocument {
  return {
    id: 'layout-pipeline-doc',
    name: 'Pipeline fixture',
    schemaVersion: SCHEMA_VERSION,
    version: 1,
    metadata: { category: 'advertising_banner', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
    canvas: createCanvas({ width: 1000, height: 800, unit: 'px' }),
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
    ...overrides,
  };
}

const byId = (report: LayoutReport, id: string) => {
  const element = report.elements.find((candidate) => candidate.id === id);
  assert.ok(element, `element ${id} must be present`);
  return element;
};

describe('layout pipeline — positions and sizes', () => {
  it('places elements at their declared transforms and reports the page', () => {
    const report = solveLayout(doc([shape('a', 100, 50, 10, 20), shape('b', 200, 100, 300, 400)]), { typography: engine });
    assert.equal(report.ok, true);
    assert.deepEqual(report.page, { x: 0, y: 0, width: 1000, height: 800 });
    assert.deepEqual(byId(report, 'a').bounds, { x: 10, y: 20, width: 100, height: 50 });
    assert.deepEqual(byId(report, 'b').bounds, { x: 300, y: 400, width: 200, height: 100 });
  });

  it('applies scale and rotation to the world matrix and the envelope', () => {
    const node = shape('rotated', 100, 100, 200, 200, {
      transform: { x: 200, y: 200, scaleX: 2, scaleY: 2, rotation: 45 },
    });
    const report = solveLayout(doc([node]), { typography: engine });
    const element = byId(report, 'rotated');
    // A 100×100 box scaled 2× and rotated 45° has an envelope of 200√2.
    close(element.bounds.width, 200 * Math.SQRT2, 1e-6, 'rotated envelope width');
    close(element.bounds.height, 200 * Math.SQRT2, 1e-6, 'rotated envelope height');
    // The reported matrix is the composed transform, so a renderer can use it directly.
    close(element.matrix.a, Math.SQRT1_2 * 2, 1e-9);
  });

  it('keeps a text node\'s frame width and a content height', () => {
    const node = text('headline', 'Hello there', { width: 400, height: 0 }, 50, 50);
    const report = solveLayout(doc([node]), { typography: engine });
    const element = byId(report, 'headline');
    assert.equal(element.bounds.width, 400);
    assert.ok(element.text);
    close(element.bounds.height, element.text?.box.height ?? -1);
    assert.ok((element.text?.lineCount ?? 0) >= 1);
  });

  it('reports a text frame that is too short instead of silently clipping', () => {
    const node = text('caption', 'One two three four five six seven eight nine ten', { width: 150, height: 30 }, 0, 0);
    const report = solveLayout(doc([node]), { typography: engine });
    assert.ok(codeOf(report.diagnostics).includes('LAYOUT_TEXT_OVERFLOW'));
  });

  it('reports a missing geometry instead of assuming a size', () => {
    const broken: SceneNode = {
      id: 'broken',
      type: 'shape',
      name: 'broken',
      transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
      visible: true,
      locked: false,
    };
    const report = solveLayout(doc([broken]), { typography: engine });
    assert.equal(report.ok, false);
    assert.equal(byId(report, 'broken').unresolved, true);
    assert.ok(codeOf(report.diagnostics).includes('LAYOUT_GEOMETRY_MISSING'));
    assert.equal(report.complete, false);
  });

  it('uses declared asset pixels for an image with no frame, and refuses to invent them', () => {
    const withAsset: SceneNode = {
      id: 'photo',
      type: 'image',
      name: 'photo',
      transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
      imagePlacement: { fit: 'cover' },
      assetId: 'asset-photo',
      visible: true,
      locked: false,
    };
    const resolved = solveLayout(
      doc([withAsset], {
        assets: [{ id: 'asset-photo', kind: 'image', uri: 'asset://photo', mimeType: 'image/jpeg', width: 1200, height: 800 }],
      }),
      { typography: engine },
    );
    assert.deepEqual(byId(resolved, 'photo').bounds, { x: 0, y: 0, width: 1200, height: 800 });

    const unresolved = solveLayout(
      doc([withAsset], { assets: [{ id: 'asset-photo', kind: 'image', uri: 'asset://photo', mimeType: 'image/jpeg' }] }),
      { typography: engine },
    );
    assert.equal(byId(unresolved, 'photo').unresolved, true);
    assert.ok(codeOf(unresolved.diagnostics).includes('LAYOUT_ASSET_DIMENSIONS_UNRESOLVED'));
  });

  it('honours per-element size constraints from options', () => {
    const report = solveLayout(doc([shape('panel', 100, 100, 0, 0)]), {
      typography: engine,
      constraints: { panel: { fixedWidth: 300, aspectRatio: 2 } },
    });
    const element = byId(report, 'panel');
    assert.equal(element.bounds.width, 300);
    assert.equal(element.bounds.height, 150);
  });

  it('reports a contradictory constraint and marks the element unresolved', () => {
    const report = solveLayout(doc([shape('panel', 100, 100, 0, 0)]), {
      typography: engine,
      constraints: { panel: { minWidth: 300, maxWidth: 200 } },
    });
    assert.equal(report.ok, false);
    assert.equal(byId(report, 'panel').unresolved, true);
    assert.ok(codeOf(report.diagnostics).includes('LAYOUT_CONSTRAINT_CONFLICT'));
  });

  it('stamps a stable render order that matches depth-first declaration order', () => {
    const report = solveLayout(
      doc([
        shape('one', 10, 10, 0, 0),
        {
          id: 'g',
          type: 'group',
          name: 'g',
          transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
          visible: true,
          locked: false,
          children: [shape('inner-1', 10, 10, 0, 0), shape('inner-2', 10, 10, 20, 0)],
        },
        shape('last', 10, 10, 0, 0),
      ]),
      { typography: engine },
    );
    assert.deepEqual(report.order, ['one', 'g', 'inner-1', 'inner-2', 'last']);
    assert.equal(report.orderMap['inner-2'], 3);
    assert.deepEqual(byId(report, 'inner-1').parentId, 'g');
    assert.equal(byId(report, 'inner-1').depth, 1);
  });
});

describe('layout pipeline — groups', () => {
  const grouped = (groupTransform: { x: number; y: number; scaleX: number; scaleY: number; rotation: number }): DesignDocument =>
    doc([
      {
        id: 'group',
        type: 'group',
        name: 'Group',
        transform: groupTransform,
        visible: true,
        locked: false,
        children: [shape('child-a', 100, 50, 10, 10), shape('child-b', 100, 50, 210, 10)],
      },
    ]);

  it('places children inside the group transform', () => {
    const report = solveLayout(grouped({ x: 100, y: 200, scaleX: 1, scaleY: 1, rotation: 0 }), { typography: engine });
    assert.deepEqual(byId(report, 'child-a').bounds, { x: 110, y: 210, width: 100, height: 50 });
    assert.deepEqual(byId(report, 'child-b').bounds, { x: 310, y: 210, width: 100, height: 50 });
    // The group's union box spans both children.
    assert.deepEqual(byId(report, 'group').groupBounds, { x: 110, y: 210, width: 300, height: 50 });
  });

  it('scales children with the group and preserves their relative gap', () => {
    const report = solveLayout(grouped({ x: 0, y: 0, scaleX: 2, scaleY: 2, rotation: 0 }), { typography: engine });
    const a = byId(report, 'child-a').bounds;
    const b = byId(report, 'child-b').bounds;
    close(a.width, 200, 1e-9, 'child width is scaled');
    // local gap: a ends at 110, b starts at 210 → 100; scaled 2× → 200
    close(b.x - (a.x + a.width), 200, 1e-9, 'the gap scales with the group');
    assert.deepEqual(report.groups[0]?.childIds, ['child-a', 'child-b']);
  });

  it('moves every child when only the parent transform changes', () => {
    const before = solveLayout(grouped({ x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 }), { typography: engine });
    const after = solveLayout(grouped({ x: 50, y: -25, scaleX: 1, scaleY: 1, rotation: 0 }), { typography: engine });
    const beforeA = byId(before, 'child-a').bounds;
    const afterA = byId(after, 'child-a').bounds;
    close(afterA.x - beforeA.x, 50);
    close(afterA.y - beforeA.y, -25);
    // Sizes are untouched: translation is not a resize.
    assert.equal(afterA.width, beforeA.width);
  });

  it('composes nested groups in the documented order', () => {
    const document = doc([
      {
        id: 'outer',
        type: 'group',
        name: 'outer',
        transform: { x: 100, y: 100, scaleX: 2, scaleY: 2, rotation: 0 },
        visible: true,
        locked: false,
        children: [
          {
            id: 'middle',
            type: 'group',
            name: 'middle',
            transform: { x: 50, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
            visible: true,
            locked: false,
            children: [shape('leaf', 10, 10, 5, 5)],
          },
        ],
      },
    ]);
    const report = solveLayout(document, { typography: engine });
    // leaf local (5,5) + middle (50,0) = (55,5); scaled 2× = (110,10); + outer (100,100) = (210,110)
    assert.deepEqual(byId(report, 'leaf').bounds, { x: 210, y: 110, width: 20, height: 20 });
    assert.equal(byId(report, 'leaf').depth, 2);
  });

  it('reports an empty group without fabricating its box', () => {
    const report = solveLayout(
      doc([
        {
          id: 'empty-group',
          type: 'group',
          name: 'empty',
          transform: { x: 10, y: 10, scaleX: 1, scaleY: 1, rotation: 0 },
          visible: true,
          locked: false,
          children: [],
        },
      ]),
      { typography: engine },
    );
    assert.equal(byId(report, 'empty-group').empty, true);
    assert.equal(byId(report, 'empty-group').groupBounds, undefined);
    assert.ok(codeOf(report.diagnostics).includes('LAYOUT_GROUP_EMPTY'));
  });

  it('measures text inside a rotated group in the text\'s own frame', () => {
    const document = doc([
      {
        id: 'rotated-group',
        type: 'group',
        name: 'rotated',
        transform: { x: 100, y: 100, scaleX: 1, scaleY: 1, rotation: 90 },
        visible: true,
        locked: false,
        children: [text('label', 'Rotated', { width: 300, height: 0 }, 0, 0)],
      },
    ]);
    const report = solveLayout(document, { typography: engine });
    const label = byId(report, 'label');
    // Measurement happens in the local frame, so the text width is the measured width
    // and the *bounds* are the rotated envelope of a 300-wide, h-tall box.
    assert.ok(label.text);
    assert.equal(label.bounds.width, Math.round((label.text?.box.height ?? 0) * 1e6) / 1e6 + 0 === 0 ? -1 : label.bounds.width);
    close(label.bounds.width, label.text?.box.height ?? -1, 1e-6, 'envelope width is the box height');
    close(label.bounds.height, 300, 1e-6, 'envelope height is the box width');
  });
});

describe('layout pipeline — grid placement', () => {
  const gridDoc = (elements: readonly SceneNode[]): DesignDocument =>
    doc(elements, {
      composition: {
        primaryPattern: 'P11',
        supportingPatterns: [],
        focalPoint: { x: 500, y: 400, strength: 0.5 },
        readingFlow: 'ltr',
        hierarchy: [{ contentId: 'headline', rank: 1, role: 'primary' }],
        zones: [],
        grid: createGrid({ columns: 4, gutter: 20, margin: { top: 40, right: 40, bottom: 40, left: 40 } }),
        constraints: { preserveContent: true, allowOverlap: true, allowedOverlapPairs: [] },
      },
    });

  it('places opted-in nodes on the document grid and sizes them to the cell', () => {
    const report = solveLayout(
      gridDoc([shape('cell', 10, 10, 0, 0, { metadata: { grid: '1,0' } })]),
      { typography: engine },
    );
    assert.ok(report.grid);
    // content 1000 - 80 = 920; gaps 3*20 = 60; column (920-60)/4 = 215
    close(report.grid?.columnWidth ?? 0, 215);
    const element = byId(report, 'cell');
    assert.equal(element.bounds.x, 40 + 215 + 20);
    assert.equal(element.bounds.width, 215);
    assert.equal(element.bounds.height, 720, 'a column-only grid spans the content height');
  });

  it('lets a node span several columns', () => {
    const report = solveLayout(
      gridDoc([shape('wide', 10, 10, 0, 0, { metadata: { grid: '0,0,2,1' } })]),
      { typography: engine },
    );
    const element = byId(report, 'wide');
    assert.equal(element.bounds.x, 40);
    close(element.bounds.width, 215 * 2 + 20, 1e-9, 'a span covers the gutter');
  });

  it('warns when a declared cell is outside the grid', () => {
    const report = solveLayout(
      gridDoc([shape('lost', 10, 10, 0, 0, { metadata: { grid: '9,0' } })]),
      { typography: engine },
    );
    assert.ok(codeOf(report.diagnostics).includes('LAYOUT_GRID_OVERFLOW'));
    // The element keeps its declared position rather than being clamped into the grid.
    assert.equal(byId(report, 'lost').bounds.x, 0);
  });

  it('does not apply the grid to nested nodes, and says so', () => {
    const report = solveLayout(
      gridDoc([
        {
          id: 'g',
          type: 'group',
          name: 'g',
          transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
          visible: true,
          locked: false,
          children: [shape('nested', 10, 10, 5, 5, { metadata: { grid: '0,0' } })],
        },
      ]),
      { typography: engine },
    );
    assert.equal(byId(report, 'nested').bounds.x, 5, 'the nested element keeps its local position');
    assert.ok(codeOf(report.diagnostics).includes('LAYOUT_GRID_OVERFLOW'));
  });

  it('exposes the calculated grid as geometry', () => {
    const report = solveLayout(gridDoc([]), { typography: engine });
    assert.ok(report.grid?.ok);
    assert.equal(report.grid?.columns.length, 4);
    assert.equal(report.grid?.cells.length, 4);
  });
});

describe('layout pipeline — overrides, responsive and collisions', () => {
  it('aligns elements to the page through an override', () => {
    const report = solveLayout(doc([shape('a', 100, 50, 10, 10), shape('b', 100, 50, 300, 400)]), {
      typography: engine,
      overrides: [{ kind: 'align', ids: ['a', 'b'], align: 'right', target: 'page' }],
    });
    close(byId(report, 'a').bounds.x + byId(report, 'a').bounds.width, 1000);
    close(byId(report, 'b').bounds.x + byId(report, 'b').bounds.width, 1000);
  });

  it('distributes elements and keeps the moved positions consistent with matrices', () => {
    const report = solveLayout(doc([shape('a', 100, 50, 0, 0), shape('b', 100, 50, 0, 0), shape('c', 100, 50, 0, 0)]), {
      typography: engine,
      overrides: [{ kind: 'distribute', ids: ['a', 'b', 'c'], axis: 'horizontal', mode: 'equal-spacing', target: 'page' }],
    });
    const a = byId(report, 'a');
    const c = byId(report, 'c');
    assert.equal(a.bounds.x, 0);
    close(c.bounds.x + c.bounds.width, 1000);
    // The matrix must agree with the moved bounds: a renderer that uses `matrix`
    // and an inspector that uses `bounds` cannot diverge.
    close(a.matrix.e, a.bounds.x, 1e-9, 'matrix.e equals the bounds origin');
  });

  it('scales geometry to a viewport deterministically and flags scaled text', () => {
    const document = doc([shape('a', 100, 50, 10, 20), text('t', 'Hello', { width: 200, height: 0 }, 0, 0)]);
    const report = solveLayout(document, {
      typography: engine,
      responsive: { viewport: { width: 2000, height: 1600 }, fit: 'contain', mode: 'scale' },
    });
    assert.equal(report.responsive?.factorX, 2);
    assert.deepEqual(byId(report, 'a').bounds, { x: 20, y: 40, width: 200, height: 100 });
    assert.equal(report.responsive?.scaledText, true, 'text is scaled, not re-measured — the flag says so');
  });

  it('preserves the aspect ratio with contain and crops with cover', () => {
    const document = doc([shape('a', 100, 100, 0, 0)]);
    // Page 1000×800 → viewport 2000×500: ratioX = 2, ratioY = 0.625.
    const contained = solveLayout(document, { typography: engine, responsive: { viewport: { width: 2000, height: 500 }, fit: 'contain' } });
    assert.equal(contained.responsive?.factorX, 0.625, 'contain takes the smaller ratio');
    assert.equal(contained.responsive?.factorY, 0.625, 'both axes use the same factor, so the aspect ratio survives');
    const covered = solveLayout(document, { typography: engine, responsive: { viewport: { width: 2000, height: 500 }, fit: 'cover' } });
    assert.equal(covered.responsive?.factorX, 2, 'cover takes the larger ratio');
    const stretched = solveLayout(document, { typography: engine, responsive: { viewport: { width: 2000, height: 500 }, fit: 'stretch' } });
    assert.equal(stretched.responsive?.factorX, 2);
    assert.equal(stretched.responsive?.factorY, 0.625);
    assert.deepEqual(byId(stretched, 'a').bounds, { x: 0, y: 0, width: 200, height: 62.5 });
  });

  it('anchors elements to the viewport edges in anchor mode', () => {
    const report = solveLayout(doc([shape('footer', 1000, 100, 0, 0, { metadata: { anchor: 'left:0,right:0,bottom:0,height:100' } })]), {
      typography: engine,
      responsive: { viewport: { width: 500, height: 400 }, mode: 'anchor' },
    });
    assert.deepEqual(byId(report, 'footer').bounds, { x: 0, y: 300, width: 500, height: 100 });
    assert.equal(report.responsive?.applied, true);
  });

  it('reports anchor mode with no anchors instead of pretending it applied', () => {
    const report = solveLayout(doc([shape('a', 10, 10, 0, 0)]), {
      typography: engine,
      responsive: { viewport: { width: 500, height: 400 }, mode: 'anchor' },
    });
    assert.equal(report.responsive?.applied, false);
    assert.ok(codeOf(report.diagnostics).includes('LAYOUT_RESPONSIVE_UNRESOLVED'));
  });

  it('detects undeclared overlap and respects a declared pair', () => {
    const nodes = [shape('a', 100, 100, 0, 0), shape('b', 100, 100, 50, 50)];
    const undeclared = solveLayout(doc(nodes), { typography: engine });
    assert.equal(undeclared.collisions.length, 1);
    assert.equal(undeclared.collisions[0]?.intent, 'unknown');

    const declared = solveLayout(
      doc(nodes, {
        composition: {
          primaryPattern: 'P11',
          supportingPatterns: [],
          focalPoint: { x: 500, y: 400, strength: 0.5 },
          readingFlow: 'ltr',
          hierarchy: [{ contentId: 'headline', rank: 1, role: 'primary' }],
          zones: [],
          grid: createGrid({}),
          constraints: { preserveContent: true, allowOverlap: true, allowedOverlapPairs: [['a', 'b']] },
        },
      }),
      { typography: engine },
    );
    assert.equal(declared.collisions[0]?.intent, 'intentional');
    assert.equal(declared.collisions[0]?.severity, 'info');
  });

  it('reports out-of-page geometry without failing the layout', () => {
    const report = solveLayout(doc([shape('bleed', 1200, 900, -100, -50)]), { typography: engine });
    assert.equal(report.outOfBounds.length, 1);
    assert.ok(report.outOfBounds[0]?.excess.left === 100);
    assert.ok(codeOf(report.diagnostics).includes('LAYOUT_CONTAINMENT_VIOLATION'));
  });

  it('skips collision detection when asked, for a geometry-only pass', () => {
    const report = solveLayout(doc([shape('a', 100, 100, 0, 0), shape('b', 100, 100, 50, 50)]), {
      typography: engine,
      detectCollisions: false,
    });
    assert.deepEqual(report.collisions, []);
  });
});

describe('layout pipeline — determinism', () => {
  it('produces identical output for identical input', () => {
    const document = validDesignPlan();
    const first = solveLayout(document, { typography: engine });
    const second = solveLayout(document, { typography: engine });
    assert.deepEqual(
      first.elements.map((element) => ({ id: element.id, bounds: element.bounds, matrix: element.matrix })),
      second.elements.map((element) => ({ id: element.id, bounds: element.bounds, matrix: element.matrix })),
    );
    assert.deepEqual(first.diagnostics.map((diagnostic) => diagnostic.code), second.diagnostics.map((diagnostic) => diagnostic.code));
    assert.deepEqual(first.order, second.order);
  });

  it('reports identical numbers whether or not the document was cloned', () => {
    const document = validDesignPlan();
    const clone = JSON.parse(JSON.stringify(document)) as DesignDocument;
    const first = solveLayout(document, { typography: engine });
    const second = solveLayout(clone, { typography: engine });
    assert.deepEqual(first.page, second.page);
    for (const element of first.elements) {
      const other = second.elements.find((candidate) => candidate.id === element.id);
      assert.deepEqual(element.bounds, other?.bounds);
    }
  });

  it('stays stable across repeated calls on the same engine (cache reuse)', () => {
    const document = validDesignPlan();
    const widths = new Set<string>();
    for (let index = 0; index < 4; index += 1) {
      const report = solveLayout(document, { typography: engine });
      widths.add(JSON.stringify(report.elements.map((element) => element.bounds)));
    }
    assert.equal(widths.size, 1, 'four solves must produce one geometry');
  });

  it('keeps a nested layout reproducible', () => {
    const document = doc([
      {
        id: 'g',
        type: 'group',
        name: 'g',
        transform: { x: 13.7, y: 4.3, scaleX: 1.3, scaleY: 0.7, rotation: 23 },
        visible: true,
        locked: false,
        children: [text('t', 'Nested text', { width: 200, height: 0 }, 5.5, 6.5)],
      },
    ]);
    const first = solveLayout(document, { typography: engine });
    const second = solveLayout(document, { typography: engine });
    assert.deepEqual(byId(first, 't').bounds, byId(second, 't').bounds);
    assert.deepEqual(byId(first, 'g').groupBounds, byId(second, 'g').groupBounds);
  });
});

describe('layout validation and reporting', () => {
  it('validates a complete report', () => {
    const document = doc([shape('a', 100, 50, 10, 10)]);
    const report = solveLayout(document, { typography: engine });
    const validation = validateLayout(document, report);
    assert.equal(validation.ok, true);
    assert.deepEqual(validation.diagnostics, []);
  });

  it('catches a report whose element set disagrees with the document', () => {
    const document = doc([shape('a', 100, 50, 10, 10), shape('b', 10, 10, 0, 0)]);
    const report = solveLayout(doc([shape('a', 100, 50, 10, 10)]), { typography: engine });
    const validation = validateLayout(document, report);
    assert.equal(validation.ok, false);
    assert.ok(codeOf(validation.diagnostics).includes('LAYOUT_UNRESOLVED'));
  });

  it('warns about a zero-area element but not as an error', () => {
    const document = doc([shape('invisible', 0, 0, 10, 10)]);
    const report = solveLayout(document, { typography: engine });
    const validation = validateLayout(document, report);
    assert.equal(validation.ok, true);
    assert.ok(codeOf(validation.diagnostics).includes('LAYOUT_GEOMETRY_INVALID'));
  });

  it('reports a layout extent that includes elements outside the page', () => {
    const report = solveLayout(doc([shape('bleed', 1200, 900, -100, -50)]), { typography: engine });
    assert.deepEqual(layoutExtent(report), { x: -100, y: -50, width: 1200, height: 900 });
  });

  it('returns a structured failure for a document with an unusable canvas', () => {
    const document = doc([], { canvas: { width: 0, height: 0, unit: 'px', background: { type: 'transparent' } } });
    const result = calculateLayout(document, { typography: engine });
    assert.equal(result.ok, false);
    assert.ok(codeOf(result.diagnostics).includes('LAYOUT_PAGE_INVALID'));
    assert.equal(result.report.elements.length, 0);
    assert.deepEqual(result.report.summary, {
      elementCount: 0,
      resolvedCount: 0,
      unresolvedCount: 0,
      textCount: 0,
      groupCount: 0,
      collisionCount: 0,
      errorCount: 1,
      warningCount: 0,
    });
  });

  it('reports a unit mismatch instead of rescaling silently', () => {
    const result = calculateLayout(doc([shape('a', 10, 10, 0, 0)]), { typography: engine, unit: 'mm' });
    assert.ok(codeOf(result.diagnostics).includes('LAYOUT_UNIT_MISMATCH'));
  });

  it('reports duplicate element IDs, because references become ambiguous', () => {
    const result = calculateLayout(doc([shape('dup', 10, 10, 0, 0), shape('dup', 20, 20, 30, 30)]), { typography: engine });
    assert.ok(codeOf(result.diagnostics).includes('LAYOUT_DOCUMENT_INVALID'));
  });

  it('survives malformed input without throwing', () => {
    for (const input of [null, undefined, 42, 'document', {}, { elements: 'nope' }] as unknown[]) {
      const result = calculateLayout(input as DesignDocument, { typography: engine });
      assert.equal(result.ok, false);
      assert.ok(result.diagnostics.length > 0);
    }
  });

  it('exposes the grid helper and the top-level entry point consistently', () => {
    const calculation = calculateGrid({
      type: 'column',
      columns: 3,
      gutter: 0,
      margin: { top: 0, right: 0, bottom: 0, left: 0 },
      enabled: true,
      container: { x: 0, y: 0, width: 300, height: 100 },
    });
    const same = gridGeometry({
      type: 'column',
      columns: 3,
      gutter: 0,
      margin: { top: 0, right: 0, bottom: 0, left: 0 },
      enabled: true,
      container: { x: 0, y: 0, width: 300, height: 100 },
    });
    assert.deepEqual(calculation, same);
    assert.equal(calculation.columnWidth, 100);
  });
});
