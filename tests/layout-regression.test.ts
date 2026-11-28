/**
 * Layout engine regression and robustness.
 *
 * Two jobs:
 *
 * 1. **Backward compatibility** — the Task 03/04 public surface still behaves
 *    exactly as it did. Adding a layout engine must not change validation, parsing,
 *    typography or knowledge results.
 * 2. **Non-throwing behaviour** — malformed documents, hostile numbers and deep
 *    nesting produce diagnostics, never exceptions. A renderer that crashes on a bad
 *    document is worse than one that refuses it.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  CODES,
  calculateLayout,
  detectCollisions,
  solveLayout,
  validateDesignPlan,
  validateLayout,
} from '../src/index.ts';
import { createCanvas, createDesignTokens, createGrid, createTypographyScale } from '../src/schema/factories.ts';
import { SCHEMA_VERSION } from '../src/schema/version.ts';
import type { DesignDocument, SceneNode } from '../src/schema/types.ts';
import { TYPOGRAPHY, createTestEngine } from './fixtures/fonts.ts';
import { validArabicPlan, validDesignPlan, validPrintPlan } from './fixtures/plans.ts';

const engine = await createTestEngine();
const codeOf = (diagnostics: readonly { code: string }[]): string[] => diagnostics.map((diagnostic) => diagnostic.code);

function doc(elements: readonly SceneNode[], overrides: Partial<DesignDocument> = {}): DesignDocument {
  return {
    id: 'regression-doc',
    name: 'Regression fixture',
    schemaVersion: SCHEMA_VERSION,
    version: 1,
    metadata: { category: 'advertising_banner', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
    canvas: createCanvas({ width: 1000, height: 1000, unit: 'px' }),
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
      focalPoint: { x: 500, y: 500, strength: 0.5 },
      readingFlow: 'ltr',
      hierarchy: [{ contentId: 'headline', rank: 1, role: 'primary' }],
      zones: [],
      grid: createGrid({}),
      constraints: { preserveContent: true, allowOverlap: true, allowedOverlapPairs: [] },
    },
    elements,
    assets: [],
    guides: [],
    settings: {},
    ...overrides,
  };
}

describe('layout engine — existing behaviour is unchanged', () => {
  it('still admits the Phase 1 fixture plans', () => {
    for (const plan of [validDesignPlan(), validPrintPlan(), validArabicPlan()]) {
      const report = validateDesignPlan(plan);
      assert.equal(report.admitted, true, `plan ${plan.id} should still be admitted`);
      assert.equal(report.result.errors.length, 0);
    }
  });

  it('still rejects an invalid plan for the same reasons', () => {
    const broken = JSON.parse(JSON.stringify(validDesignPlan())) as Record<string, unknown>;
    (broken as { canvas: { width: number } }).canvas.width = -5;
    const report = validateDesignPlan(broken);
    assert.equal(report.admitted, false);
    assert.ok(codeOf(report.result.errors).includes(CODES.CANVAS_DIMENSION_INVALID));
  });

  it('lay out the documented fixtures without touching them', () => {
    const plan = validDesignPlan();
    const snapshot = JSON.stringify(plan);
    solveLayout(plan, { typography: engine });
    assert.equal(JSON.stringify(plan), snapshot, 'solving must not mutate the document');
  });

  it('exposes the layout diagnostics codes additively', () => {
    // Every layout code is namespaced and present; renaming one would break consumers.
    const expected = [
      'LAYOUT_DOCUMENT_INVALID',
      'LAYOUT_CONFIG_INVALID',
      'LAYOUT_PAGE_INVALID',
      'LAYOUT_UNIT_MISMATCH',
      'LAYOUT_GEOMETRY_MISSING',
      'LAYOUT_GEOMETRY_INVALID',
      'LAYOUT_TRANSFORM_INVALID',
      'LAYOUT_TRANSFORM_DEGENERATE',
      'LAYOUT_CONSTRAINT_CONFLICT',
      'LAYOUT_CONSTRAINT_UNSATISFIED',
      'LAYOUT_ASPECT_RATIO_INVALID',
      'LAYOUT_ASSET_DIMENSIONS_UNRESOLVED',
      'LAYOUT_GRID_INVALID',
      'LAYOUT_GRID_OVERFLOW',
      'LAYOUT_ALIGN_EMPTY_SELECTION',
      'LAYOUT_DISTRIBUTION_INSUFFICIENT_SPACE',
      'LAYOUT_GROUP_EMPTY',
      'LAYOUT_OVERLAP_DETECTED',
      'LAYOUT_OVERLAP_INTENTIONAL',
      'LAYOUT_CONTAINMENT_VIOLATION',
      'LAYOUT_TEXT_OVERFLOW',
      'LAYOUT_TEXT_UNMEASURED',
      'LAYOUT_RESPONSIVE_ANCHOR_INVALID',
      'LAYOUT_RESPONSIVE_UNRESOLVED',
      'LAYOUT_UNRESOLVED',
    ];
    for (const code of expected) {
      assert.ok(code in CODES, `missing diagnostic code ${code}`);
    }
  });

  it('validates a document containing groups against the whole tree, not the top level', async () => {
    // The report is flattened depth-first, so its length is the tree size. Comparing it
    // with `document.elements.length` reported every grouped document as unresolved.
    const { solveLayout: solve, validateLayout: validate } = await import('../src/index.ts');
    const shape = (id: string, x: number, y: number, size: number): SceneNode => ({
      id,
      type: 'shape',
      name: id,
      transform: { x, y, scaleX: 1, scaleY: 1, rotation: 0 },
      geometry: { width: size, height: size },
      visible: true,
      locked: false,
    });
    const grouped = doc([
      {
        id: 'outer',
        type: 'group',
        name: 'outer',
        transform: { x: 100, y: 100, scaleX: 1, scaleY: 1, rotation: 0 },
        visible: true,
        locked: false,
        children: [
          {
            id: 'inner',
            type: 'group',
            name: 'inner',
            transform: { x: 10, y: 10, scaleX: 1, scaleY: 1, rotation: 0 },
            visible: true,
            locked: false,
            children: [shape('leaf', 1, 1, 4)],
          },
        ],
      },
      shape('standalone', 400, 400, 50),
    ]);
    const report = solve(grouped, { typography: engine });
    assert.equal(report.elements.length, 4, 'the report flattens the tree: 2 groups + 2 shapes');
    assert.deepEqual(validate(grouped, report).diagnostics, [], 'a valid grouped document must validate');
    // Nested offsets compose: 100 + 10 + 1.
    assert.deepEqual(report.elements.find((element) => element.id === 'leaf')?.bounds, { x: 111, y: 111, width: 4, height: 4 });
  });

  it('treats "page" and "safe-area" as reserved container names, and groups as containers', () => {
    const shape = (id: string, x: number, y: number, size: number, metadata?: Record<string, string>): SceneNode => ({
      id,
      type: 'shape',
      name: id,
      transform: { x, y, scaleX: 1, scaleY: 1, rotation: 0 },
      geometry: { width: size, height: size },
      visible: true,
      locked: false,
      ...(metadata === undefined ? {} : { metadata }),
    });
    const contained = calculateLayout(
      doc([
        shape('in-page', 10, 10, 50, { container: 'page' }),
        shape('escapes-page', 990, 990, 50, { container: 'page' }),
      ]),
      { typography: engine },
    );
    // A container that resolves must not be reported as missing geometry, and the element
    // that fits must produce no containment error. (`escapes-page` legitimately produces
    // one; the page-overflow warning is a separate, expected finding.)
    assert.equal(
      contained.diagnostics.filter(
        (diagnostic) => diagnostic.code === 'LAYOUT_CONTAINMENT_VIOLATION' && /has no geometry/.test(diagnostic.message),
      ).length,
      0,
      'container "page" must resolve to real geometry',
    );
    const containedErrors = contained.diagnostics.filter(
      (diagnostic) => diagnostic.code === 'LAYOUT_CONTAINMENT_VIOLATION' && diagnostic.severity === 'error',
    );
    assert.equal(containedErrors.length, 1, 'only the escaping element violates containment');
    assert.match(containedErrors[0]?.message ?? '', /escapes-page/);

    const escaping = calculateLayout(
      doc([shape('escapes', 990, 990, 50, { container: 'page' })]),
      { typography: engine },
    );
    // Two findings share the code: the page-overflow warning and the declared-container
    // error. Select the declared one explicitly rather than by position.
    const violation = escaping.diagnostics.find(
      (diagnostic) => diagnostic.code === 'LAYOUT_CONTAINMENT_VIOLATION' && /must stay inside/.test(diagnostic.message),
    );
    assert.ok(violation, 'an element leaving its declared container must be reported');
    assert.equal(violation.severity, 'error', 'a declared containment contract is required, not advisory');

    // A group is a legitimate container for its own children.
    const grouped = calculateLayout(
      doc([
        {
          id: 'card',
          type: 'group',
          name: 'card',
          transform: { x: 100, y: 100, scaleX: 1, scaleY: 1, rotation: 0 },
          visible: true,
          locked: false,
          children: [shape('inner', 10, 10, 20, { container: 'card' })],
        },
      ]),
      { typography: engine },
    );
    assert.equal(
      grouped.diagnostics.filter((diagnostic) => diagnostic.code === 'LAYOUT_CONTAINMENT_VIOLATION').length,
      0,
      'a group must be usable as a declared container',
    );
  });

  it('reports children on a non-group element instead of dropping the subtree', () => {
    // The schema allows children only on groups and the validator rejects this, but
    // `calculateLayout` deliberately accepts unvalidated documents. Silence here would
    // make the subtree vanish from the report with no explanation.
    const illegal = doc([
      {
        id: 'shape-with-child',
        type: 'shape',
        name: 'shape with child',
        transform: { x: 50, y: 50, scaleX: 1, scaleY: 1, rotation: 0 },
        geometry: { width: 100, height: 100 },
        visible: true,
        locked: false,
        children: [
          {
            id: 'orphan',
            type: 'shape',
            name: 'orphan',
            transform: { x: 5, y: 5, scaleX: 1, scaleY: 1, rotation: 0 },
            geometry: { width: 10, height: 10 },
            visible: true,
            locked: false,
          },
        ],
      },
    ]);
    const result = calculateLayout(illegal, { typography: engine });
    const diagnostic = result.diagnostics.find((entry) => entry.code === 'LAYOUT_DOCUMENT_INVALID');
    assert.ok(diagnostic, 'the illegal nesting must be reported');
    assert.equal(diagnostic.severity, 'error');
    assert.match(diagnostic.message, /only groups may nest/);
    assert.equal(result.report.elements.length, 2, 'the child must still appear in the report');
    assert.deepEqual(result.report.elements.find((element) => element.id === 'orphan')?.bounds, {
      x: 55,
      y: 55,
      width: 10,
      height: 10,
    });
  });

  it('does not import a renderer, DOM or AI provider from the layout layer', async () => {
    // A static read is the honest check: the modules must not reference DOM APIs.
    const { readFileSync } = await import('node:fs');
    const files = [
      'src/geometry/rect.ts',
      'src/geometry/transform.ts',
      'src/geometry/units.ts',
      'src/layout/solve.ts',
      'src/layout/grid.ts',
      'src/layout/alignment.ts',
      'src/layout/groups.ts',
      'src/layout/collision.ts',
      'src/layout/text-geometry.ts',
      'src/layout/constraints.ts',
      'src/layout/index.ts',
    ];
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      for (const forbidden of ['document.createElement', 'window.', 'canvas.getContext', 'from \'../ai/', 'fetch(']) {
        assert.ok(!source.includes(forbidden), `${file} must not reference ${forbidden}`);
      }
    }
  });
});

describe('layout engine — robustness', () => {
  it('never throws for a document whose elements are not an array', () => {
    const broken = { ...doc([]), elements: 'not an array' } as unknown as DesignDocument;
    const result = calculateLayout(broken, { typography: engine });
    assert.equal(result.ok, false);
  });

  it('never throws for a canvas with non-finite dimensions', () => {
    const broken = doc([], {
      canvas: { width: Number.POSITIVE_INFINITY, height: Number.NaN, unit: 'px', background: { type: 'transparent' } },
    });
    const result = calculateLayout(broken, { typography: engine });
    assert.equal(result.ok, false);
    assert.ok(codeOf(result.diagnostics).includes('LAYOUT_PAGE_INVALID'));
  });

  it('reports a non-finite transform rather than producing NaN geometry', () => {
    const result = calculateLayout(
      doc([
        {
          id: 'nan',
          type: 'shape',
          name: 'nan',
          transform: { x: Number.NaN, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
          geometry: { width: 10, height: 10 },
          visible: true,
          locked: false,
        },
      ]),
      { typography: engine },
    );
    assert.equal(result.ok, false);
    assert.ok(codeOf(result.diagnostics).includes('LAYOUT_TRANSFORM_INVALID'));
    const element = result.report.elements[0];
    assert.equal(element?.unresolved, true);
    assert.equal(Number.isFinite(element?.bounds.x ?? Number.NaN), true, 'the reported bounds stay finite');
  });

  it('reports a zero scale instead of dividing by it', () => {
    const result = calculateLayout(
      doc([
        {
          id: 'collapsed',
          type: 'shape',
          name: 'collapsed',
          transform: { x: 0, y: 0, scaleX: 1, scaleY: 0, rotation: 0 },
          geometry: { width: 10, height: 10 },
          visible: true,
          locked: false,
        },
      ]),
      { typography: engine },
    );
    assert.equal(result.ok, false);
    assert.ok(codeOf(result.diagnostics).includes('LAYOUT_TRANSFORM_DEGENERATE'));
  });

  it('survives deeply nested groups without blowing the stack', () => {
    let node: SceneNode = {
      id: 'leaf',
      type: 'shape',
      name: 'leaf',
      transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
      geometry: { width: 1, height: 1 },
      visible: true,
      locked: false,
    };
    for (let depth = 0; depth < 40; depth += 1) {
      node = {
        id: `group-${depth}`,
        type: 'group',
        name: `group-${depth}`,
        transform: { x: 1, y: 1, scaleX: 1, scaleY: 1, rotation: 0 },
        visible: true,
        locked: false,
        children: [node],
      };
    }
    const result = calculateLayout(doc([node]), { typography: engine });
    // MAX_GROUP_DEPTH is 16; the deeper subtree is reported, not crashed on.
    assert.ok(codeOf(result.diagnostics).includes('LAYOUT_GROUP_EMPTY'));
  });

  it('handles a large document in reasonable time', () => {
    const elements: SceneNode[] = Array.from({ length: 2000 }, (_, index) => ({
      id: `el-${String(index).padStart(4, '0')}`,
      type: 'shape' as const,
      name: `shape ${index}`,
      transform: { x: (index % 40) * 25, y: Math.floor(index / 40) * 25, scaleX: 1, scaleY: 1, rotation: 0 },
      geometry: { width: 20, height: 20, shape: 'rect' as const },
      visible: true,
      locked: false,
    }));
    const started = performance.now();
    const result = calculateLayout(doc(elements), { typography: engine });
    const elapsed = performance.now() - started;
    assert.equal(result.report.elements.length, 2000);
    assert.equal(result.report.complete, true);
    // Generous bound: the point is that an O(n²) accident would blow far past it.
    assert.ok(elapsed < 5000, `2000 elements took ${elapsed.toFixed(0)}ms`);
  });

  it('is not sensitive to element declaration order for per-element geometry', () => {
    const a: SceneNode = {
      id: 'a',
      type: 'shape',
      name: 'a',
      transform: { x: 10, y: 10, scaleX: 1, scaleY: 1, rotation: 0 },
      geometry: { width: 50, height: 50 },
      visible: true,
      locked: false,
    };
    const b: SceneNode = { ...a, id: 'b', transform: { x: 300, y: 10, scaleX: 1, scaleY: 1, rotation: 0 } };
    const forward = solveLayout(doc([a, b]), { typography: engine });
    const reversed = solveLayout(doc([b, a]), { typography: engine });
    for (const id of ['a', 'b']) {
      assert.deepEqual(
        forward.elements.find((element) => element.id === id)?.bounds,
        reversed.elements.find((element) => element.id === id)?.bounds,
      );
    }
  });

  it('returns the same collision set for a shuffled input', () => {
    const boxes = Array.from({ length: 30 }, (_, index) => ({
      id: `b-${String(index).padStart(2, '0')}`,
      bounds: { x: (index * 7) % 100, y: (index * 13) % 100, width: 40, height: 40 },
      kind: 'shape' as const,
    }));
    const shuffled = [...boxes].reverse();
    const first = detectCollisions(boxes);
    const second = detectCollisions(shuffled);
    assert.deepEqual(
      first.collisions.map((collision) => `${collision.pair[0]}|${collision.pair[1]}|${collision.type}`).sort(),
      second.collisions.map((collision) => `${collision.pair[0]}|${collision.pair[1]}|${collision.type}`).sort(),
    );
  });

  it('prunes the broad phase only where pruning is possible', () => {
    // 200 boxes in a row, 10 wide, 30 apart: no two x-intervals overlap, so a correct
    // sweep tests a small multiple of n. A naive implementation would test 19 900 pairs.
    const disjoint = Array.from({ length: 200 }, (_, index) => ({
      id: `d-${String(index).padStart(3, '0')}`,
      bounds: { x: index * 30, y: 0, width: 10, height: 10 },
      kind: 'shape' as const,
    }));
    const sparse = detectCollisions(disjoint);
    assert.equal(sparse.collisions.length, 0);
    assert.ok(sparse.candidatePairs <= 200, `candidate pairs was ${sparse.candidatePairs} for 200 disjoint boxes`);

    // Conversely, 30 boxes stacked on the same rect share every x-interval, so no
    // pruning is possible and every pair must be tested: 30·29/2 = 435. Asserting the
    // high number documents the worst case instead of pretending the sweep always wins.
    const stacked = Array.from({ length: 30 }, (_, index) => ({
      id: `s-${String(index).padStart(2, '0')}`,
      bounds: { x: 0, y: 0, width: 10, height: 10 },
      kind: 'shape' as const,
    }));
    const dense = detectCollisions(stacked);
    assert.equal(dense.candidatePairs, 435, 'fully coincident boxes cannot be pruned');
    assert.equal(dense.collisions.length, 200, 'the default report cap for a degenerate layout');
    assert.ok(
      dense.diagnostics.some((diagnostic) => diagnostic.message.includes('truncated')),
      'a truncated collision report must say so rather than silently dropping entries',
    );
    // The cap is a reporting guard, not a detection limit: it can be raised explicitly.
    assert.equal(detectCollisions(stacked, { policy: { maxReported: 500 } }).collisions.length, 435);
  });

  it('does not mutate the input box array', () => {
    const boxes = [{ id: 'a', bounds: { x: 0, y: 0, width: 10, height: 10 } }];
    const snapshot = JSON.stringify(boxes);
    detectCollisions(boxes);
    assert.equal(JSON.stringify(boxes), snapshot);
  });

  it('validates a report produced from an invalid document without throwing', () => {
    const broken = doc([
      {
        id: 'broken',
        type: 'shape',
        name: 'broken',
        transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
        visible: true,
        locked: false,
      },
    ]);
    const report = solveLayout(broken, { typography: engine });
    const validation = validateLayout(broken, report);
    assert.equal(validation.ok, false);
    assert.ok(validation.diagnostics.length > 0);
  });

  it('treats a text node without a text block as a reported geometry problem', () => {
    const noText: SceneNode = {
      id: 'empty-text',
      type: 'text',
      name: 'empty text',
      transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
      geometry: { width: 100, height: 20 },
      visible: true,
      locked: false,
    };
    const result = calculateLayout(doc([noText]), { typography: engine });
    assert.equal(result.ok, false);
    assert.ok(codeOf(result.diagnostics).includes('LAYOUT_GEOMETRY_MISSING'));
  });

  it('propagates the typography engine\'s own diagnostics with re-pathed locations', () => {
    // A line height below the font's ascent+descent is a warning from Task 04.
    const result = calculateLayout(
      doc([
        {
          id: 'tight',
          type: 'text',
          name: 'tight',
          transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 },
          geometry: { width: 600, height: 300 },
          text: { content: 'Tight leading', language: 'en', typography: { ...TYPOGRAPHY.latin, lineHeight: 0.9 } },
          visible: true,
          locked: false,
        },
      ]),
      { typography: engine },
    );
    const diagnostic = result.diagnostics.find((entry) => entry.code === 'TEXT_LINE_HEIGHT_BELOW_METRICS');
    assert.ok(diagnostic, 'the typography warning must reach the layout report');
    assert.ok(diagnostic.path.startsWith('elements[0].text'), `path was ${diagnostic.path}`);
    assert.equal(diagnostic.severity, 'warning');
  });
});
