# Creative Studio — Design Platform Documentation

> A documentation foundation for a proposed AI-assisted, editable graphic-design platform, plus the
> implemented first layers of the design engine: the **canonical design schema**, a **brief
> intelligence parser**, a **design-plan validator**, a **typography measurement and text layout
> engine** (HarfBuzz shaping, font management, Unicode wrapping, fitting, overflow diagnostics), and a
> **deterministic layout & geometry engine** (grids, constraints, alignment, groups, collision
> analysis), with 643 automated tests and a CI workflow.
>
> The platform as a whole is still a proposed product. Rendering, scene composition, the editor,
> export, and AI provider integration are **not implemented**. See
> [Implementation status](#implementation-status) for the exact boundary.

## Documentation map and authority

Read the document for the kind of decision being made; do not treat this README as a second implementation specification.

| Document | Audience | Authority |
|---|---|---|
| `AGENTS.md` | Coding agents and developers | Repository inspection, implementation, security, testing, and reporting behavior. It does not instruct the runtime design model. |
| `DESIGN_SYSTEM.md` | Runtime AI Designer and human designers | Creative principles, style direction, typography, color, assets, and visual decision rules. |
| `DESIGN_PATTERNS_LIBRARY.md` | Runtime AI Designer and composition implementation | Reusable compositional strategies and their selection/adaptation—not fixed templates. |
| `DESIGN_ENGINE_SPEC.md` | Implementers of the design platform | Proposed architecture, canonical data contract, deterministic construction, rendering boundary, and implementation strategy. |
| `DESIGN_QUALITY_METRICS.md` | Quality Engine, Runtime AI Designer, and human reviewers | Scoring, hard gates, validation procedures, critique, revision, and delivery statuses. |
| `docs/ARCHITECTURE.md` | Implementers | What Phases 1 and 3 actually implement: layer map, technology justification, parser safety rules, validator guarantees, typography architecture, and known limitations. |
| `docs/TYPOGRAPHY.md` | Implementers and reviewers | The typography engine: shaping and measurement semantics, font/fallback rules, wrapping and fitting policies, diagnostic codes, script evidence, fixture provenance/licensing, and limits. |
| `docs/LAYOUT.md` | Implementers and reviewers | The layout & geometry engine: coordinate and transform semantics, constraint strengths, grid maths, the 14-stage pipeline and its ordering constraints, typography integration, collision intent/severity, public API, and limits. |
| `IMPLEMENTATION_REPORT.md` | Reviewers of Task 03-R | What this task added, the commands actually run and their results, and the remaining limitations. |

**Precedence:** (1) the checked-out implementation and tests determine what exists; (2) `AGENTS.md` governs coding-agent behavior; (3) `DESIGN_ENGINE_SPEC.md` is authoritative for proposed architecture and shared data structures; (4) `DESIGN_SYSTEM.md` is authoritative for creative rules; (5) `DESIGN_PATTERNS_LIBRARY.md` supplies reusable structures subordinate to the brief and design system; (6) `DESIGN_QUALITY_METRICS.md` is authoritative for evaluation and acceptance. If a requirement conflicts with user content, preserve the user's factual content and flag unresolved ambiguity. If documents conflict, follow this precedence, resolve the conflict in documentation, and do not silently invent an implementation.

## Product intent

The intended product helps people create original, editable digital and print visual communications—such as posters, social graphics, flyers, brochures, cards, and editorial layouts. It should use structured content, deliberate art direction, layout and typography systems, an editable scene graph, rendering, and quality review rather than depend on fixed templates or a flattened generated image.

This is an aspirational product scope, **not a claim that any listed feature is built**. Specific feature acceptance criteria belong in the Engine Spec and Quality Metrics; visual judgment belongs in the Design System and Patterns Library.

## Shared terminology and responsibility boundaries

- **Coding Agent:** inspects and changes the repository, follows its real stack, implements and tests approved requirements, and reports verified outcomes. It does not act as the runtime designer or claim unbuilt functionality.
- **Runtime AI Designer:** interprets the brief and proposes creative intent, priorities, and revisions as validated structured data. It does not execute code, bypass validation, or directly render arbitrary markup.
- **Design Engine:** deterministic services that validate structured intent, calculate geometry and text/layout constraints, and construct an editable document/scene graph.
- **Renderer:** turns that document into a visual preview/output. Rendering is not a quality verdict.
- **Quality Engine:** runs deterministic checks and organizes evidence; visual critique is advisory and must cite rendered evidence. Hard failures cannot be overridden by a weighted score, and uncertain/production-sensitive decisions route to Human Review.
- **Human Review:** resolves subjective or ambiguous decisions, reviews failed/uncertain outputs, and approves production-sensitive delivery where required.

The normative end-to-end creative sequence is: **Brief Analysis → Communication Objective → Creative Direction → Composition Strategy → Visual Hierarchy → Typography → Color → Asset Selection → Construction → Rendering → Quality Evaluation → Revision.** Re-render and re-evaluate after revision; deliver only after acceptance. The detailed hand-offs and data contract are in `DESIGN_ENGINE_SPEC.md`.

## Implementation status

### Implemented and tested (Task 03 Phase 1, Task 04 Phase 3 typography, Task 05 layout)

Repository inspection before Phase 1 found only documentation — no source, tests or manifest.
Phase 1 added the TypeScript foundation; Task 04 added the typography engine (one runtime
dependency, `harfbuzzjs`); Task 05 added the layout & geometry engine (no new dependency).
Everything in these lists is verified by `npm test` (643 tests) and `npm run typecheck`.

Foundation (Task 03, Phase 1):

| Capability | Location | Verified by |
|---|---|---|
| Canonical design contract: `DesignBrief`, `DesignDocument`, `CanvasConfig`, `DesignTokens`, `ArtDirection`, `CompositionPlan`, `HierarchyItem`, `TypographyToken`, `DesignAsset`, `SceneNode`, `DesignConstraints` | `src/schema/types.ts` | typecheck + validator tests |
| Schema versioning with a supported-version window | `src/schema/version.ts` | `schema.test.ts` |
| Explicit units (`px`/`mm`/`cm`/`in`), no implicit px↔physical conversion | `src/schema/units.ts` | `schema.test.ts` |
| Safe-default factories | `src/schema/factories.ts` | `schema.test.ts` |
| Natural-language brief → structured `DesignBrief` (English, Bengali, Arabic, Urdu; RTL and mixed-script detection) | `src/brief/` | `brief-parser.test.ts` |
| Explicit evidence, assumptions, open questions and conflicts for every brief field | `src/brief/types.ts` | `brief-parser.test.ts` |
| Design-plan validation with stable machine-readable error/warning codes | `src/validation/` | `plan-validator.test.ts` |
| Pattern metadata compiled from `DESIGN_PATTERNS_LIBRARY.md` (100 patterns) with a drift test | `tools/`, `src/knowledge/` | `pattern-integration.test.ts` |
| Stable identifier catalogues from the design documents | `src/knowledge/ids.ts` | `pattern-integration.test.ts` |
| Admission gate so invalid plans cannot proceed to a renderer | `src/validation/design-plan.ts` | `pipeline.test.ts` |
| Machine-readable pattern selection rules (§2.2, §2.3, §1.1, §16.2, §24), advisory only | `src/knowledge/selection-guidance.ts` | `knowledge-selection.test.ts` |
| AI provider *interface* with untrusted-proposal validation; no provider implemented | `src/ai/` | `ai-provider.test.ts` |
| Runnable end-to-end example with a non-zero exit on any failed expectation | `examples/foundation-smoke.ts` | `npm run example` |
| Type-check and test CI on Node 22.18 (declared floor) and 22.x, plus a generated-metadata drift check | `.github/workflows/ci.yml` | GitHub Actions |

Typography engine (Task 04, Phase 3 — measurement and layout only):

| Capability | Location | Verified by |
|---|---|---|
| Font registration from bytes/paths/data URIs, TTF/OTF/WOFF 1.0, metadata measured from the font (upem, extents, cap/x-height, GSUB/GPOS tags, `cmap` coverage); WOFF2 and `.ttc` rejected explicitly | `src/typography/font-*.ts` | `typography-fonts.test.ts` |
| Font resolution with weights/styles, family stacks, generic-family mapping, and *reported* fallback (never silent substitution) | `src/typography/font-registry.ts` | `typography-fonts.test.ts`, `typography-overflow.test.ts` |
| Real HarfBuzz shaping: Latin kerning/ligatures, Bengali conjuncts (`ক্ষ`), kar/phala/reph, Arabic contextual joining and diacritics, Urdu Nastaliq, mixed-script runs | `src/typography/shaper.ts`, `script-runs.ts` | `typography-shaping.test.ts` |
| Advance-based measurement: width/height, line boxes, baselines, `letterSpacing` per grapheme, `wordSpacing` per space, units | `src/typography/measure.ts`, `layout.ts` | `typography-measure.test.ts` |
| Unicode-aware wrapping: `Intl.Segmenter` graphemes, UAX #14 subset, ZWSP/danda/hyphen breaks, number protection, opt-in cluster-safe emergency breaking, hard newlines | `src/typography/line-break.ts`, `wrap.ts` | `typography-wrap.test.ts` |
| Fitting by measured bisection (`shrink`/`clip`/`fail`) bounded by `minFontSize`, with `maxWidth`/`maxHeight`/`maxLines` | `src/typography/fit.ts` | `typography-fit.test.ts` |
| Structured overflow report and stable `TEXT_*`/`FONT_*`/`GLYPH_*`/`SHAPING_*` diagnostics | `src/typography/overflow.ts` | `typography-overflow.test.ts` |
| Canonical layout output for a future renderer, including per-line visual run order for RTL/mixed text, plus a scene-node entry point (`layoutSceneText`) | `src/typography/layout.ts`, `engine.ts` | `typography-overflow.test.ts` |
| Additive-only public API and unchanged foundation behaviour | `src/index.ts`, `src/validation/` | `typography-regression.test.ts` |

Full reference and limitations: `docs/TYPOGRAPHY.md`.

Layout & geometry engine (Task 05 — geometry only; no rendering):

| Capability | Location | Verified by |
|---|---|---|
| Pure geometry primitives: points, sizes, rects, intersection, union, containment, inset/outset, gaps, explicit rounding, `1e-9` tolerance | `src/geometry/rect.ts` | `layout-geometry.test.ts` |
| Affine transforms with a documented composition order (`T·R·S`, child applied before parent), tight AABB of rotated rects, singular-matrix detection, decomposition | `src/geometry/transform.ts` | `layout-geometry.test.ts` |
| Explicit unit conversion that refuses `px ↔ physical` without a DPI, and never silently rescales a document | `src/geometry/units.ts` | `layout-geometry.test.ts`, `layout-regression.test.ts` |
| Strength-aware constraints: `required` never silently violated (structured `conflict`), `preferred` relaxed and reported, `optional` never fatal; min/max, aspect ratio, anchors, containment | `src/layout/constraints.ts` | `layout-constraints-grid.test.ts` |
| Grids: column, modular, baseline, symmetric/asymmetric (weights), golden-ratio, thirds; gutters, outer margins, nested grids; validated configs; last track pinned to the content edge so cells never drift | `src/layout/grid.ts` | `layout-constraints-grid.test.ts` |
| Element sizing/positioning for every schema node type: frame, intrinsic, asset- or content-derived, proportional and anchored — with unresolved-geometry diagnostics instead of made-up dimensions | `src/layout/solve.ts` | `layout-pipeline.test.ts`, `layout-regression.test.ts` |
| Typography integration: every text box measured by the Task 04 engine (no duplicate measurement), width/height/line boxes/baselines preserved, all `TEXT_*`/`FONT_*` diagnostics propagated, shrink-to-fit delegated to measured bisection | `src/layout/text-geometry.ts` | `layout-text.test.ts` |
| Alignment (left/center/right/stretch, top/middle/bottom/stretch, edge alignment to page, container, element or selection) and distribution (equal spacing, equal centres, fixed gap, space-between/around/evenly) with insufficient-space diagnostics | `src/layout/alignment.ts` | `layout-constraints-grid.test.ts` |
| Group geometry: nested groups, union bounds, translation/scale/rotation, world matrices, reparenting that preserves world position, no child-relationship rewriting | `src/layout/groups.ts` | `layout-groups-collision.test.ts` |
| Collision detection: full/partial overlap, edge and corner touching, containment, out-of-bounds, text/text and text/image; intent from `allowedOverlapPairs`, grouping and metadata so not every overlap is an error; IDs, intersection rect, type, severity, code and suggested resolution | `src/layout/collision.ts` | `layout-groups-collision.test.ts`, `layout-pipeline.test.ts` |
| Responsive foundation: uniform `contain`/`cover` scaling and anchor-based re-flow, deterministic per viewport, with unresolved/invalid anchor diagnostics | `src/layout/solve.ts` | `layout-pipeline.test.ts` |
| Deterministic 14-stage pipeline (documented ordering: text measured before world composition, grid before composition, overrides recomposed) returning page/element/group/text/grid geometry, collisions, constraint info, spec diagnostics and a layout status | `src/layout/solve.ts`, `index.ts` | `layout-pipeline.test.ts`, `layout-regression.test.ts` |
| Public façade `calculateLayout` / `validateLayout` plus focused operations, exported from the package entry point, non-throwing for malformed input | `src/layout/index.ts`, `src/index.ts` | all six layout test files |
| 2000-element document solved in well under a second; identical results across repeated runs and shuffled input order | `src/layout/` | `layout-regression.test.ts` |

Run the checks:

```bash
npm install
npm run typecheck   # tsc --noEmit
npm test            # 643 tests via node --test
npm run example     # end-to-end smoke test of the Definition of Done
npm run check       # typecheck + tests
```

### Not implemented (documented targets, not shipped behaviour)

- **No rendering, SVG generation, PNG/JPEG/PDF export.**
- **No rendering of geometry** — positions, sizes and grids are calculated (Task 05), but nothing is
  drawn: no SVG, Canvas, PDF, glyph outlines or draw calls.
- **No scene composition** — `CompositionPlan` is still validated as *intent*. The layout engine
  solves a `DesignDocument`; the step that turns a pattern + composition plan into scene nodes is
  future work.
- **Layout limits.** A fixed-sequence resolver, not a general constraint solver: sibling-coupled
  constraints ("equal widths"), percentage/`em` sizing and breakpoint cascades are unsupported and
  reported, not approximated. Path elements collide by bounding box only, `justify` and vertical
  writing modes are not laid out, and there is no incremental layout. See `docs/LAYOUT.md` §12.
- **No rendering of text, and no scene geometry engine.** Text is shaped, measured, wrapped and
  fitted (Task 04), and the results carry glyph ids, clusters, advances, line boxes and baselines,
  but no glyph outlines or draw calls are produced. Brief-time headline capacity remains a
  character-count *warning*, explicitly not measurement.
- **Typography limits.** Bidi is a level-1 approximation (no embedding levels or isolates); line
  breaking is a documented UAX #14 subset without hyphenation; WOFF2, `.ttc`, variable-font axes,
  colour fonts and vertical writing modes are unsupported. Urdu Nastaliq style depends on the
  supplied font and is warned about, not synthesised.
- **No quality scoring, critique or revision.** Geometric collision detection exists (Task 05);
  turning geometrically-detected overlaps into design-quality verdicts is the Quality Engine's job
  and does not exist.
- **No editor, undo/redo, persistence or collaboration.**
- **No pattern selection or art-direction generation** — pattern *metadata* is available; choosing a
  pattern remains the Runtime AI Designer's future job.
- **No AI provider integration.** The parser is deterministic and offline by design. `src/ai/` defines
  only the *interface* a future provider must satisfy, and `NoAiProvider` is the shipped default: it
  refuses to answer. A proposal that reaches the code is treated as untrusted and must pass
  `validateAiBriefProposal`, which rejects a factual field that cannot be quoted from the user's own
  text. Interface and validation are implemented and tested; **no model is called, and no AI
  capability should be claimed from this.**
- **No per-pattern failure guidance.** The library supplies only `Structure`, `Construction` and
  `Best for` per entry, so `avoidWhen`, `commonMistakes`, `validationChecks`, `adaptationRules` and
  `complexity` are absent. They are reported as missing (`PATTERN_GUIDANCE_INCOMPLETE`,
  `unmetDecisionContractItems`) rather than invented.
- **No JSON Schema export.** The contract is TypeScript plus a runtime validator; generating a
  machine-readable JSON Schema is a documented future step (`docs/ARCHITECTURE.md` §9.6), not a
  shipped artefact.

Feature descriptions elsewhere in the specialist documents remain **requirements and design intent**
unless a row above says otherwise. Do not describe the platform as producing finished designs.

## Audit report — Task 01

### Summary of changes

- Replaced the former README’s overlapping product pitch and second, competing technical specification with this concise entry point, explicit authority order, role boundaries, status statement, audit findings, and a dependency-aware roadmap. Detailed creative and technical knowledge remains in the four specialist documents.
- Narrowed `AGENTS.md` to development-agent behavior. Runtime creative judgment is delegated to the design documents instead of repeated as a second AI system prompt.
- Made the exact creative workflow, six system responsibilities, canonical contract ownership, pattern-vs-template distinction, quality gates, and feature-status language explicit across the specialist documents.
- Added operational decision rules and validation procedures so the creative principles and quality targets can be implemented and tested.

### Resolved contradictions and duplication

1. **Two competing architecture descriptions:** the README’s long architecture and the Engine Spec described the same system with different labels and stage orders. The README is now an index; the Engine Spec owns the architecture and pipeline.
2. **Runtime designer vs coding agent:** `AGENTS.md` previously mixed repository tasks with runtime design-generation instructions. It now governs coding work only; creative decisions are specified in `DESIGN_SYSTEM.md`, patterns in the library, and acceptance in Quality Metrics.
3. **Pipeline ordering:** overlapping workflows omitted or reordered typography, color, assets, construction, render, and evaluation. One canonical sequence is stated above and detailed in the Engine Spec; quality evaluation is a downstream gate, not a parallel design stage.
4. **Pattern identity and template repetition:** composition examples could be read as coordinate templates. Patterns are now explicitly metadata/strategy; the Engine computes geometry from the canonical plan, brief, and canvas.
5. **Implementation claims:** the former README named `src/core`, `src/quality`, code modules, tests, and present limitations, although none of those paths or tests exists in the tracked repository. Those claims were removed and replaced with a verified documentation-only status; all capabilities are labeled as proposed until evidenced.
6. **Data-contract drift:** the pattern document had a second, incompatible `CompositionPlan`; the quality report example used `overallScore` while its TypeScript schema used `totalScore`. The Engine Spec now owns the shared plan and the report consistently uses `totalScore`.
7. **Quality score vs hard failure:** a numeric total could appear to approve a design that fails content/render/export. Acceptance now requires passing hard gates regardless of score, with reviewer escalation when visual evidence cannot be produced.
8. **“Implement it” vs no code:** requirements are preserved but distinguished from delivery status. The roadmap sequences implementation rather than implying it already exists.

### Missing or incomplete requirements

- No executable schemas, API/AI-provider integration, rendering/editor implementation, export pipeline, automated validators, tests, or build setup are present in this repository.
- The target contract still needs a versioned machine-readable schema and migration policy when implementation begins; the TypeScript shapes in the Engine Spec are illustrative contracts, not generated types.
- Font licensing/embedding, asset provenance and licensing, privacy/retention of user content, and content-safety policy need product decisions before production use.
- Print profiles, color management/ICC behavior, bleed and crop marks, PDF conformance, and the supported export formats need explicit product-level choices before “print-ready” can be claimed.
- The visual critic needs a defined evidence input, uncertainty behavior, reproducibility strategy, and human-review queue. It must not fabricate inspection results.
- Accessibility criteria for editor controls and exported design content need separate acceptance tests; visual color contrast alone is not sufficient.
- Undo/redo, persistence, collaboration, recovery, localization, and supported browser/device targets are not yet scoped as implementable contracts.

### Recommended implementation roadmap

1. ~~**Foundation and scope:** adopt the canonical document/brief/plan schemas from the Engine Spec, define units, IDs, defaults, validation errors, versioning, and migrations; add schema and factory tests before UI or AI work.~~ **Done in Phase 1** — implemented in `src/schema/` and `src/validation/`; see [Implementation status](#implementation-status) and `docs/ARCHITECTURE.md`. Schema *migrations* are not yet written; only the supported-version window is enforced.
2. **Deterministic document/render slice:** implement a minimal editable scene graph and one renderer/export path using the repository’s chosen stack (none is established here). Validate preview/export parity, bounds, asset references, and deterministic output.
3. ~~**Typography and localization:** implement measured text layout, font availability/fallback, script shaping and direction, overflow detection.~~ **Measured text layout, font fallback, shaping, RTL/mixed-run ordering, overflow detection and fitting are done in Task 04** (`src/typography/`, `docs/TYPOGRAPHY.md`). Still open: rendering, full UAX #9 bidi, hyphenation, vertical/colour/variable fonts, and multilingual **visual regression fixtures** (none can exist before a renderer).
4. **Composition and editing:** add grid/spacing/layout constraints and a minimal editor with selection, transforms, undo/redo, and accessibility checks. Keep pattern metadata separate from computed geometry.
5. **AI orchestration:** define validated request/response schemas, provider boundary, factual-content preservation, prompt/version logging, security/privacy limits, and deterministic fallback. Have AI return plans, never executable markup. **Partially prepared in Phase 1:** the validated plan schema, the admission gate, the deterministic brief parser, and the provider *interface* with untrusted-proposal validation exist; **no model call exists yet.**
6. **Quality gates:** implement deterministic validators and evidence-bearing reports first; add rendered-image critique only after a reliable renderer. Add bounded revisions (default maximum three), re-render/re-evaluation, and human escalation; test critical failures and score boundaries.
7. **Production output and hardening:** decide supported digital/print formats and color/print profiles, validate assets and licensing, add export conformance tests, performance/security testing, recovery, and release acceptance.

At every phase, update implementation status only from code and tests. Do not promise later-phase features as present.
