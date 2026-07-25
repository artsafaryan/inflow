# 3d-asset-gen

Procedural 3D asset generation from reference images, built on the
[img2threejs](https://github.com/img2threejs/img2threejs) pipeline: a reference
photo is reconstructed as a **code-only procedural Three.js model** (no mesh
files), then exported to GLB for use in Blender, Roblox, or any glTF consumer.

## Current asset

**Hi-Power Handgun** — Browning Hi-Power pattern service pistol game prop,
reconstructed from a single left-profile reference photo
(`references/handgun/hipower-side.png`).

- Generated factory: `src/createHiPowerHandgunModel.ts` → returns a `THREE.Group`
- Sculpt spec + review history: `pipeline/handgun/spec.json`
- Pass renders + comparison sheets: `pipeline/handgun/renders/`
- GLB export: `exports/hi-power-handgun.glb`

Stated approximations (single low-res view): right side mirrored, rollmark text
abstracted, serrations/checkering map-realized, internals not modeled.

## Commands

- `npm run build` — bundle the viewer
- `npm run preview` — serve the viewer at http://localhost:4173
- `npm run typecheck` — TypeScript check
- `npm run render` — headless Chromium render of review views into `pipeline/handgun/renders/`
- `npm run export-glb` — render + export `exports/hi-power-handgun.glb`

## Importing the GLB

- **Blender**: File → Import → glTF 2.0. Scale is real-world meters (~0.20 m long).
- **Roblox Studio**: 3D Importer accepts the `.glb`; parts arrive as separate
  MeshParts (all well under the triangle cap). Rescale to studs on import.

## Pipeline notes

The img2threejs skill repo is cloned separately (not vendored here). The spec in
`pipeline/handgun/` was authored through its staged gates: reference admission →
pre-spec assessment + detail inventory → strict spec validation → pass-gated
code generation (blockout → structural → form → material → surface → lighting →
interaction → optimization) with a render/compare/review loop at each pass.
