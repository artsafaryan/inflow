import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { BokehPass } from 'three/examples/jsm/postprocessing/BokehPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

export type ProceduralModelOptions = {
  wireframe?: boolean;
  castShadow?: boolean;
  receiveShadow?: boolean;
  textureSize?: number;
  textureAnisotropy?: number;
  qualityPriority?: 'reference-fidelity' | 'balanced';
};

export type ProceduralModelRuntime = {
  nodes: Record<string, THREE.Object3D>;
  meshes: Record<string, THREE.Mesh>;
  sockets: Record<string, THREE.Object3D>;
  colliders: Record<string, unknown>;
  destructionGroups: Record<string, THREE.Object3D[]>;
};

type SculptMaterialSpec = Record<string, any>;

// bevelEnabled defaults to true on THREE.ExtrudeGeometry and rounds every
// corner — sharp/pointed profiles (blades, fork tines, spikes) need
// bevelEnabled: false plus lineTo()-only path segments near the tip, since a
// curve command cannot produce a true converging point.
function buildExtrudeShape(points: [number, number][], holes?: [number, number][][]): THREE.Shape {
  const shape = new THREE.Shape();
  if (points.length > 0) {
    shape.moveTo(points[0][0], points[0][1]);
    for (let i = 1; i < points.length; i += 1) {
      shape.lineTo(points[i][0], points[i][1]);
    }
  }
  // Cutouts (e.g. an oval wire-cutter hole) as THREE.Path added to shape.holes —
  // dep-free boolean subtraction via the tessellator, no CSG library needed.
  for (const loop of holes ?? []) {
    if (loop.length < 3) continue;
    const path = new THREE.Path();
    path.moveTo(loop[0][0], loop[0][1]);
    for (let i = 1; i < loop.length; i += 1) path.lineTo(loop[i][0], loop[i][1]);
    path.closePath();
    shape.holes.push(path);
  }
  return shape;
}

// Build an N-gon oval loop (for hole authoring from a compact {cx,cy,rx,ry} descriptor).
function ovalLoop(cx: number, cy: number, rx: number, ry: number, seg = 24): [number, number][] {
  const loop: [number, number][] = [];
  for (let i = 0; i < seg; i += 1) {
    const a = (i / seg) * Math.PI * 2;
    loop.push([cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]);
  }
  return loop;
}

function buildExtrudeGeometry(profile: { points: [number, number][]; depth: number; holes?: [number, number][][]; ovalHoles?: { cx: number; cy: number; rx: number; ry: number }[] }): THREE.ExtrudeGeometry {
  const holes = [...(profile.holes ?? []), ...((profile.ovalHoles ?? []).map((o) => ovalLoop(o.cx, o.cy, o.rx, o.ry)))];
  const shape = buildExtrudeShape(profile.points, holes);
  return new THREE.ExtrudeGeometry(shape, {
    depth: profile.depth,
    bevelEnabled: false,
    steps: 1,
  });
}

function hashString(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function readLayerNumber(value: unknown, keys: string[], fallback: number): number {
  if (typeof value === 'number') return value;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of keys) {
      if (typeof record[key] === 'number') return record[key] as number;
    }
  }
  return fallback;
}

function hexToRgb(hex: string): [number, number, number] {
  const normalized = /^#[0-9a-f]{3}$/i.test(hex)
    ? '#' + hex.slice(1).split('').map((part) => part + part).join('')
    : hex;
  const value = /^#[0-9a-f]{6}$/i.test(normalized) ? Number.parseInt(normalized.slice(1), 16) : 0x8a7a5f;
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function materialPalette(spec: SculptMaterialSpec): string[] {
  const palette = spec.colorVariation?.palette;
  if (Array.isArray(palette) && palette.length > 0) return palette.filter((value) => typeof value === 'string');
  const secondary = spec.albedo?.secondary;
  const colors = [spec.baseColor ?? spec.color ?? spec.albedo?.dominant, ...(Array.isArray(secondary) ? secondary : [])];
  return colors.filter((value): value is string => typeof value === 'string' && value.startsWith('#'));
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function smoothCurve(value: number): number {
  return value * value * (3 - 2 * value);
}

function periodicHash(x: number, y: number, seed: number, periodX: number, periodY: number): number {
  const wrappedX = ((x % periodX) + periodX) % periodX;
  const wrappedY = ((y % periodY) + periodY) % periodY;
  let value = Math.imul(wrappedX + seed * 17, 374761393) ^ Math.imul(wrappedY + seed * 31, 668265263);
  value = Math.imul(value ^ (value >>> 13), 1274126177);
  return ((value ^ (value >>> 16)) >>> 0) / 4294967295;
}

function periodicValueNoise(u: number, v: number, seed: number, periodX: number, periodY: number): number {
  const x = u * periodX;
  const y = v * periodY;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const tx = smoothCurve(x - x0);
  const ty = smoothCurve(y - y0);
  const a = periodicHash(x0, y0, seed, periodX, periodY);
  const b = periodicHash(x0 + 1, y0, seed, periodX, periodY);
  const c = periodicHash(x0, y0 + 1, seed, periodX, periodY);
  const d = periodicHash(x0 + 1, y0 + 1, seed, periodX, periodY);
  return THREE.MathUtils.lerp(THREE.MathUtils.lerp(a, b, tx), THREE.MathUtils.lerp(c, d, tx), ty);
}

type SurfaceBand = {
  frequency: number;
  amplitude: number;
  stretchX: number;
  stretchY: number;
  ridge: boolean;
};

function surfaceBands(spec: SculptMaterialSpec): SurfaceBand[] {
  const source = Array.isArray(spec.surfaceFrequencyBands) ? spec.surfaceFrequencyBands : [];
  const parsed = source.flatMap((item: unknown) => {
    if (!item || typeof item !== 'object') return [];
    const band = item as Record<string, unknown>;
    const frequency = typeof band.frequency === 'number' ? band.frequency : 0;
    const amplitude = typeof band.amplitude === 'number' ? band.amplitude : 0;
    if (frequency <= 0 || amplitude <= 0) return [];
    const stretch = Array.isArray(band.stretch) ? band.stretch : [1, 1];
    const description = `${String(band.pattern ?? '')} ${String(band.role ?? '')}`.toLowerCase();
    return [{
      frequency,
      amplitude,
      stretchX: typeof stretch[0] === 'number' ? Math.max(0.1, stretch[0]) : 1,
      stretchY: typeof stretch[1] === 'number' ? Math.max(0.1, stretch[1]) : 1,
      ridge: /(ridge|groove|grain|fiber|striated|crack)/.test(description),
    }];
  });
  return parsed.length > 0 ? parsed : [
    { frequency: 2, amplitude: 0.42, stretchX: 1, stretchY: 1, ridge: false },
    { frequency: 12, amplitude: 0.22, stretchX: 1, stretchY: 1, ridge: false },
    { frequency: 56, amplitude: 0.08, stretchX: 1, stretchY: 1, ridge: false },
  ];
}

function sampleSurface(u: number, v: number, bands: SurfaceBand[], seed: number): number {
  let value = 0;
  let weight = 0;
  for (let index = 0; index < bands.length; index += 1) {
    const band = bands[index];
    const periodX = Math.max(1, Math.round(band.frequency * band.stretchX));
    const periodY = Math.max(1, Math.round(band.frequency * band.stretchY));
    let sample = periodicValueNoise(u, v, seed + index * 1013, periodX, periodY);
    if (band.ridge) sample = 1 - Math.abs(sample * 2 - 1);
    value += sample * band.amplitude;
    weight += band.amplitude;
  }
  return weight > 0 ? clamp01(value / weight) : 0.5;
}

function mixPalette(colors: [number, number, number][], value: number): [number, number, number] {
  if (colors.length === 1) return colors[0];
  const scaled = clamp01(value) * (colors.length - 1);
  const index = Math.min(colors.length - 2, Math.floor(scaled));
  const mix = scaled - index;
  const a = colors[index];
  const b = colors[index + 1];
  return [
    Math.round(THREE.MathUtils.lerp(a[0], b[0], mix)),
    Math.round(THREE.MathUtils.lerp(a[1], b[1], mix)),
    Math.round(THREE.MathUtils.lerp(a[2], b[2], mix)),
  ];
}

type ColorGradientStop = { offset: number; color: string };
type ColorGradientSpec = {
  type: 'linear' | 'radial';
  axis: [number, number];
  stops: ColorGradientStop[];
};

function parseRgba(value: string): [number, number, number] {
  const match = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(value);
  if (!match) return [138, 122, 95];
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

// Analytical per-pixel gradient sample. The extraction schema's colorGradient carries
// exact rgba(...) stop colors (see extract_part_color_recipe.py), so this samples the
// same trend directly in JS math rather than round-tripping through a Canvas 2D
// createLinearGradient/createRadialGradient object — same visual result, and it composes
// directly with the existing noise/height-correlated colorVariation blend below.
function sampleColorGradient(gradient: ColorGradientSpec, u: number, v: number): [number, number, number] {
  const stops = gradient.stops.length >= 2 ? gradient.stops : [{ offset: 0, color: 'rgba(138,122,95,1)' }, { offset: 1, color: 'rgba(138,122,95,1)' }];
  let t: number;
  if (gradient.type === 'radial') {
    const [cx, cy] = gradient.axis;
    const dx = u - cx;
    const dy = v - cy;
    const maxRadius = Math.max(0.001, Math.hypot(Math.max(cx, 1 - cx), Math.max(cy, 1 - cy)));
    t = clamp01(Math.hypot(dx, dy) / maxRadius);
  } else {
    const [ax, ay] = gradient.axis;
    const projection = (u - 0.5) * ax + (v - 0.5) * ay;
    const maxProjection = 0.5 * (Math.abs(ax) + Math.abs(ay)) || 0.5;
    t = clamp01(projection / maxProjection + 0.5);
  }
  const scaled = t * (stops.length - 1);
  const index = Math.min(stops.length - 2, Math.max(0, Math.floor(scaled)));
  const mix = scaled - index;
  const a = parseRgba(stops[index].color);
  const b = parseRgba(stops[index + 1].color);
  return [
    THREE.MathUtils.lerp(a[0], b[0], mix),
    THREE.MathUtils.lerp(a[1], b[1], mix),
    THREE.MathUtils.lerp(a[2], b[2], mix),
  ];
}

function writePixel(data: Uint8ClampedArray, offset: number, red: number, green: number, blue: number): void {
  data[offset] = Math.max(0, Math.min(255, Math.round(red)));
  data[offset + 1] = Math.max(0, Math.min(255, Math.round(green)));
  data[offset + 2] = Math.max(0, Math.min(255, Math.round(blue)));
  data[offset + 3] = 255;
}

function makeCanvas(size: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  return canvas;
}

function createMapTexture(
  canvas: HTMLCanvasElement,
  colorSpace: THREE.ColorSpace,
  spec: SculptMaterialSpec,
  options: ProceduralModelOptions,
): THREE.CanvasTexture {
  const texture = new THREE.CanvasTexture(canvas);
  const projection = spec.textureProjection && typeof spec.textureProjection === 'object' ? spec.textureProjection : {};
  const repeat = Array.isArray(projection.repeat) ? projection.repeat : [2, 2];
  texture.colorSpace = colorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(
    typeof repeat[0] === 'number' ? repeat[0] : 2,
    typeof repeat[1] === 'number' ? repeat[1] : 2,
  );
  texture.anisotropy = Math.max(1, Math.round(options.textureAnisotropy ?? projection.anisotropy ?? 8));
  texture.needsUpdate = true;
  return texture;
}

type ProceduralTextureSet = {
  albedo: THREE.Texture;
  roughness: THREE.Texture;
  height: THREE.Texture;
  normal: THREE.Texture;
  ao: THREE.Texture;
  source: 'reference-pixel-extraction' | 'procedural';
};

function referenceMapUrl(spec: SculptMaterialSpec, channel: string): string | null {
  const reference = spec.referencePbr;
  if (!reference || typeof reference !== 'object') return null;
  if (reference.usable === false) return null;
  const confidence = typeof reference.confidence === 'number'
    ? reference.confidence
    : (typeof reference.estimatedFidelity === 'number' ? reference.estimatedFidelity : 0);
  const threshold = typeof reference.targetThreshold === 'number' ? reference.targetThreshold : 0.7;
  if (confidence < threshold) return null;
  const maps = reference.maps;
  if (!maps || typeof maps !== 'object') return null;
  const map = (maps as Record<string, unknown>)[channel];
  if (!map || typeof map !== 'object') return null;
  const record = map as Record<string, unknown>;
  const url = typeof record.url === 'string' && record.url.trim() ? record.url : record.path;
  return typeof url === 'string' && url.trim() ? url : null;
}

function createLoadedMapTexture(
  url: string,
  colorSpace: THREE.ColorSpace,
  spec: SculptMaterialSpec,
  options: ProceduralModelOptions,
): THREE.Texture {
  const texture = new THREE.TextureLoader().load(url);
  const projection = spec.textureProjection && typeof spec.textureProjection === 'object' ? spec.textureProjection : {};
  const repeat = Array.isArray(projection.repeat) ? projection.repeat : [1, 1];
  texture.colorSpace = colorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(
    typeof repeat[0] === 'number' ? repeat[0] : 1,
    typeof repeat[1] === 'number' ? repeat[1] : 1,
  );
  texture.anisotropy = Math.max(1, Math.round(options.textureAnisotropy ?? projection.anisotropy ?? 8));
  texture.needsUpdate = true;
  return texture;
}

function makeReferenceTextureSet(spec: SculptMaterialSpec, options: ProceduralModelOptions): ProceduralTextureSet | null {
  const albedo = referenceMapUrl(spec, 'albedo');
  const roughness = referenceMapUrl(spec, 'roughness');
  const height = referenceMapUrl(spec, 'height');
  const normal = referenceMapUrl(spec, 'normal');
  const ao = referenceMapUrl(spec, 'ao');
  if (!albedo || !roughness || !height || !normal || !ao) return null;
  return {
    albedo: createLoadedMapTexture(albedo, THREE.SRGBColorSpace, spec, options),
    roughness: createLoadedMapTexture(roughness, THREE.NoColorSpace, spec, options),
    height: createLoadedMapTexture(height, THREE.NoColorSpace, spec, options),
    normal: createLoadedMapTexture(normal, THREE.NoColorSpace, spec, options),
    ao: createLoadedMapTexture(ao, THREE.NoColorSpace, spec, options),
    source: 'reference-pixel-extraction',
  };
}

function makeProceduralTextureSet(
  id: string,
  spec: SculptMaterialSpec,
  options: ProceduralModelOptions,
): ProceduralTextureSet | null {
  if (typeof document === 'undefined') return null;
  const qualityFirst = (options.qualityPriority ?? 'reference-fidelity') === 'reference-fidelity';
  const requested = options.textureSize ?? spec.textureResolution;
  const requestedSize = typeof requested === 'number' && Number.isFinite(requested)
    ? requested
    : (qualityFirst ? 1024 : 512);
  const size = Math.max(256, Math.min(2048, 2 ** Math.round(Math.log2(requestedSize))));
  const canvases = {
    albedo: makeCanvas(size),
    roughness: makeCanvas(size),
    height: makeCanvas(size),
    normal: makeCanvas(size),
    ao: makeCanvas(size),
  };
  const contexts = {
    albedo: canvases.albedo.getContext('2d'),
    roughness: canvases.roughness.getContext('2d'),
    height: canvases.height.getContext('2d'),
    normal: canvases.normal.getContext('2d'),
    ao: canvases.ao.getContext('2d'),
  };
  if (!contexts.albedo || !contexts.roughness || !contexts.height || !contexts.normal || !contexts.ao) return null;
  const images = {
    albedo: contexts.albedo.createImageData(size, size),
    roughness: contexts.roughness.createImageData(size, size),
    height: contexts.height.createImageData(size, size),
    normal: contexts.normal.createImageData(size, size),
    ao: contexts.ao.createImageData(size, size),
  };
  const seed = hashString(id);
  const bands = surfaceBands(spec);
  const heightField = new Float32Array(size * size);
  const roughnessField = new Float32Array(size * size);
  const palette = materialPalette(spec);
  const fallback = typeof spec.baseColor === 'string' ? spec.baseColor : '#8A7A5F';
  const colors = (palette.length >= 2 ? palette : [fallback, '#6E614B', '#A08F70']).map(hexToRgb);
  const baseRoughness = clamp01(readLayerNumber(spec.roughness, ['base'], 0.76));
  const roughnessVariation = clamp01(readLayerNumber(spec.roughness, ['variation'], 0.18));
  const colorAmplitude = clamp01(readLayerNumber(spec.colorVariation, ['amplitude', 'variation'], 0.18));
  const heightCorrelation = clamp01(readLayerNumber(spec.colorVariation, ['heightCorrelation'], 0.3));
  const colorGradient: ColorGradientSpec | undefined = spec.colorGradient;
  for (let y = 0; y < size; y += 1) {
    const v = y / size;
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const index = y * size + x;
      const height = sampleSurface(u, v, bands, seed + 101);
      const roughNoise = sampleSurface(u, v, bands, seed + 7001);
      const colorNoise = sampleSurface(u, v, bands, seed + 15013);
      heightField[index] = height;
      roughnessField[index] = clamp01(baseRoughness + (roughNoise - 0.5) * roughnessVariation * 2);
      let color: [number, number, number];
      if (colorGradient) {
        // Evidence-derived spatial gradient (Plan 1.3 Workstream C) takes priority
        // over the noise-based palette blend below — it is a measured trend, not a guess.
        color = sampleColorGradient(colorGradient, u, v);
      } else {
        const paletteValue = clamp01(
          0.5 + (colorNoise - 0.5) * colorAmplitude * 2 + (height - 0.5) * heightCorrelation
        );
        color = mixPalette(colors, paletteValue);
      }
      writePixel(images.albedo.data, index * 4, color[0], color[1], color[2]);
    }
  }
  const normalStrength = Math.max(0.05, readLayerNumber(spec.normal, ['strength', 'amplitude'], 0.35));
  const aoStrength = clamp01(readLayerNumber(spec.ambientOcclusion, ['cavityStrength', 'strength'], 0.35));
  for (let y = 0; y < size; y += 1) {
    const up = ((y - 1 + size) % size) * size;
    const down = ((y + 1) % size) * size;
    for (let x = 0; x < size; x += 1) {
      const left = (x - 1 + size) % size;
      const right = (x + 1) % size;
      const index = y * size + x;
      const center = heightField[index];
      const dx = (heightField[y * size + right] - heightField[y * size + left]) * normalStrength * 6;
      const dy = (heightField[down + x] - heightField[up + x]) * normalStrength * 6;
      const inverseLength = 1 / Math.sqrt(dx * dx + dy * dy + 1);
      const normalX = -dx * inverseLength;
      const normalY = -dy * inverseLength;
      const normalZ = inverseLength;
      const neighborAverage = (
        heightField[y * size + left] + heightField[y * size + right]
        + heightField[up + x] + heightField[down + x]
      ) * 0.25;
      const cavity = Math.max(0, neighborAverage - center);
      const ao = clamp01(1 - aoStrength * (cavity * 12 + (1 - center) * 0.16));
      const offset = index * 4;
      const heightByte = center * 255;
      const roughnessByte = roughnessField[index] * 255;
      writePixel(images.height.data, offset, heightByte, heightByte, heightByte);
      writePixel(images.roughness.data, offset, roughnessByte, roughnessByte, roughnessByte);
      writePixel(
        images.normal.data, offset,
        (normalX * 0.5 + 0.5) * 255,
        (normalY * 0.5 + 0.5) * 255,
        (normalZ * 0.5 + 0.5) * 255,
      );
      writePixel(images.ao.data, offset, ao * 255, ao * 255, ao * 255);
    }
  }
  contexts.albedo.putImageData(images.albedo, 0, 0);
  contexts.roughness.putImageData(images.roughness, 0, 0);
  contexts.height.putImageData(images.height, 0, 0);
  contexts.normal.putImageData(images.normal, 0, 0);
  contexts.ao.putImageData(images.ao, 0, 0);
  return {
    albedo: createMapTexture(canvases.albedo, THREE.SRGBColorSpace, spec, options),
    roughness: createMapTexture(canvases.roughness, THREE.NoColorSpace, spec, options),
    height: createMapTexture(canvases.height, THREE.NoColorSpace, spec, options),
    normal: createMapTexture(canvases.normal, THREE.NoColorSpace, spec, options),
    ao: createMapTexture(canvases.ao, THREE.NoColorSpace, spec, options),
    source: 'procedural',
  };
}

function createSculptMaterial(id: string, spec: SculptMaterialSpec, options: ProceduralModelOptions): THREE.MeshPhysicalMaterial {
  const textures = makeReferenceTextureSet(spec, options) ?? makeProceduralTextureSet(id, spec, options);
  const material = new THREE.MeshPhysicalMaterial({
    color: textures ? 0xffffff : new THREE.Color(typeof spec.baseColor === 'string' ? spec.baseColor : '#8A7A5F'),
    roughness: textures ? 1 : clamp01(readLayerNumber(spec.roughness, ['base'], 0.76)),
    metalness: clamp01(readLayerNumber(spec.metalness, ['base'], 0.0)),
    clearcoat: clamp01(readLayerNumber(spec.clearcoat, ['base', 'amount'], 0)),
    clearcoatRoughness: clamp01(readLayerNumber(spec.clearcoatRoughness, ['base'], 0.25)),
    transmission: clamp01(readLayerNumber(spec.transmission, ['base', 'amount'], 0)),
    ior: Math.max(1, readLayerNumber(spec.ior, ['base', 'value'], 1.5)),
    thickness: Math.max(0, readLayerNumber(spec.thickness, ['base', 'amount'], 0)),
    attenuationDistance: Math.max(0.001, readLayerNumber(spec.attenuationDistance, ['base', 'value'], Infinity)),
    attenuationColor: new THREE.Color(typeof spec.attenuationColor === 'string' ? spec.attenuationColor : '#ffffff'),
    sheen: clamp01(readLayerNumber(spec.sheen, ['base', 'amount'], 0)),
    sheenColor: new THREE.Color(typeof spec.sheenColor === 'string' ? spec.sheenColor : '#ffffff'),
    sheenRoughness: clamp01(readLayerNumber(spec.sheenRoughness, ['base'], 1.0)),
    iridescence: clamp01(readLayerNumber(spec.iridescence, ['base', 'amount'], 0)),
    iridescenceIOR: Math.max(1, readLayerNumber(spec.iridescenceIOR, ['base', 'value'], 1.3)),
    anisotropy: clamp01(readLayerNumber(spec.anisotropy, ['base', 'amount'], 0)),
    anisotropyRotation: readLayerNumber(spec.anisotropy, ['rotation'], 0),
    specularIntensity: clamp01(readLayerNumber(spec.specularIntensity, ['base'], 1.0)),
    specularColor: new THREE.Color(typeof spec.specularColor === 'string' ? spec.specularColor : '#ffffff'),
    emissive: new THREE.Color(typeof spec.emissive === 'string' ? spec.emissive : '#000000'),
    emissiveIntensity: Math.max(0, readLayerNumber(spec.emissiveIntensity, ['base'], 1.0)),
    opacity: clamp01(readLayerNumber(spec.opacity, ['base'], 1)),
    transparent: readLayerNumber(spec.transmission, ['base', 'amount'], 0) > 0 || readLayerNumber(spec.opacity, ['base'], 1) < 1,
    alphaTest: Math.max(0, readLayerNumber(spec.alpha, ['cutoff', 'alphaTest'], 0)),
    wireframe: options.wireframe ?? false,
    side: spec.doubleSided === true ? THREE.DoubleSide : THREE.FrontSide,
  });
  if (textures) {
    material.map = textures.albedo;
    material.roughnessMap = textures.roughness;
    material.normalMap = textures.normal;
    material.normalScale.setScalar(Math.max(0.05, readLayerNumber(spec.normal, ['strength', 'amplitude'], 0.35)));
    material.aoMap = textures.ao;
    material.aoMap.channel = 0;
    material.aoMapIntensity = readLayerNumber(spec.ambientOcclusion, ['cavityStrength', 'strength'], 0.35);
    const bumpScale = Math.max(0, readLayerNumber(spec.bump, ['amplitude', 'strength'], 0));
    if (bumpScale > 0) {
      material.bumpMap = textures.height;
      material.bumpScale = bumpScale;
    }
    const displacementScale = Math.max(0, readLayerNumber(spec.displacement, ['amplitude', 'strength'], 0));
    if (displacementScale > 0) {
      material.displacementMap = textures.height;
      material.displacementScale = displacementScale;
      material.displacementBias = -displacementScale * 0.5;
    }
  }
  material.envMapIntensity = readLayerNumber(spec, ['envMapIntensity'], 0.8);
  material.userData.sculptMaterial = spec;
  material.userData.proceduralMapsIndependent = true;
  material.userData.pbrTextureSource = textures?.source ?? 'flat-fallback';
  material.userData.referencePbr = spec.referencePbr ?? null;
  material.needsUpdate = true;
  return material;
}

type AttachmentEndpoint = {
  start: THREE.Vector3;
  midpoint: THREE.Vector3;
  quaternion: THREE.Quaternion;
  length: number;
  baseRadius: number;
  endRadius: number;
};

function readVector3(value: unknown, fallback: [number, number, number]): THREE.Vector3 {
  if (Array.isArray(value) && value.length === 3 && value.every((item) => typeof item === 'number')) {
    return new THREE.Vector3(value[0], value[1], value[2]);
  }
  return new THREE.Vector3(fallback[0], fallback[1], fallback[2]);
}

function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function makeAttachmentEndpoint(attachment: unknown): AttachmentEndpoint | null {
  if (!attachment || typeof attachment !== 'object') return null;
  const record = attachment as Record<string, unknown>;
  const start = readVector3(record.localStart, [0, 0, 0]);
  const end = readVector3(record.localEnd, [0, 1, 0]);
  const delta = end.clone().sub(start);
  const length = delta.length();
  if (length <= 0.0001) return null;
  const direction = delta.clone().normalize();
  const quaternion = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction);
  const baseRadius = Math.max(0.005, readNumber(record.baseRadius, 0.06));
  const endRadius = Math.max(0.003, readNumber(record.endRadius, baseRadius * 0.55));
  return {
    start,
    midpoint: delta.multiplyScalar(0.5),
    quaternion,
    length,
    baseRadius,
    endRadius,
  };
}

// Generated from ObjectSculptSpec target: Hi-Power Handgun
// Sculpt build pass: optimization-pass
// This factory is intentionally pass-gated. Finish browser screenshot review before unlocking deeper passes.
export function createHiPowerHandgunModel(options: ProceduralModelOptions = {}): THREE.Group {
  const root = new THREE.Group();
  root.name = "Hi-Power Handgun";
  root.userData.reconstructionEvidence = {"itemFamily": null, "subtype": null, "componentAdapter": null, "route": null, "exactnessTier": null, "referenceCamera": {"solved": false, "fovDegrees": 40.0, "aspect": 1.0, "orientation": {"yaw": 0.0, "pitch": 0.0, "roll": 0.0}, "positionHint": [0.0, 0.0, 3.0], "note": "For likeness work, solve the reference camera (forge/stage1_intake/solve_camera_pose.py) so the review render aligns with the photo and the reference can be projected. Confirm by overlay review."}, "approximationNotes": []};

  const materialMap: Record<string, THREE.Material> = {};
  materialMap["blued-steel"] = createSculptMaterial(
    "blued-steel",
    {"id": "blued-steel", "name": "Worn satin blued carbon steel", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#23262b", "color": "#23262b", "albedo": {"dominant": "#23262b", "secondary": ["#191c1f", "#2e3237", "#3c4046"], "samplingNotes": "Palette re-curated by visual review: raw crop palette was contaminated by white background / specular pixels (bright-steel crop backgroundNoise 353), which produced a white-gradient slide in the first material render.", "map": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/blued-steel/blued-steel_albedo.png", "channel": "albedo", "source": "curated-procedural-map", "url": "blued-steel_albedo.png"}}, "colorVariation": {"palette": ["#23262b", "#191c1f", "#2e3237", "#3c4046"], "pattern": "reference-derived pixel palette", "amplitude": 0.1, "heightCorrelation": 0.42}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.16, "role": "reference-derived broad albedo and height breakup"}, {"id": "meso", "frequency": 14.0, "amplitude": 0.266, "role": "reference-derived cracks, ridges, pores, grain, or leaf clusters"}, {"id": "micro", "frequency": 72.0, "amplitude": 0.121, "role": "reference-derived micro highlight breakup under grazing light"}], "roughness": {"base": 0.52, "variation": 0.12, "map": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/blued-steel/blued-steel_roughness.png", "channel": "roughness", "source": "curated-procedural-map", "url": "blued-steel_roughness.png"}, "localResponse": "reference-derived roughness estimate; cavities and textured zones trend rougher, bright highlights trend smoother"}, "metalness": {"base": 0.85, "variation": 0.05}, "normal": {"pattern": "reference-derived height-gradient normal map", "strength": 0.188, "map": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/blued-steel/blued-steel_normal.png", "channel": "normal", "source": "curated-procedural-map", "url": "blued-steel_normal.png"}, "heightSource": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/blued-steel/blued-steel_height.png", "channel": "height", "source": "curated-procedural-map", "url": "blued-steel_height.png"}, "space": "tangent"}, "bump": {"pattern": "reference-derived height field", "amplitude": 0.012, "map": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/blued-steel/blued-steel_height.png", "channel": "height", "source": "curated-procedural-map", "url": "blued-steel_height.png"}}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.38, "contactShadowBias": 0.35, "map": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/blued-steel/blued-steel_ao.png", "channel": "ao", "source": "curated-procedural-map", "url": "blued-steel_ao.png"}, "notes": "Reference-derived cavity estimate from local height minima; verify against grazing-light screenshot."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [{"id": "engraving-band", "region": "slide left flat mid-band", "albedoShift": "#2e3138", "roughnessDelta": 0.1, "note": "Abstract shallow rollmark band; text partially legible in source but not reproduced literally"}, {"id": "serration-cavities", "region": "slide rear serration band", "albedoShift": "#17191d", "roughnessDelta": 0.15, "note": "Vertical groove field realized in normal/roughness maps"}, {"id": "edge-wear", "region": "bevel edges, muzzle nose, control levers", "albedoShift": "#8b8f96", "roughnessDelta": -0.15, "note": "Bright holster wear prominent in reference"}, {"id": "reference-pbr-pixel-evidence", "type": "material-map-evidence", "evidenceRefs": ["full-object"], "channels": ["albedo", "roughness", "height", "normal", "ambient-occlusion"], "notes": "Use generated maps as material evidence, then refine after browser screenshot comparison."}], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there.", "Reference-derived maps are estimates from image pixels; verify with neutral, grazing, and reference-matched renders.", "Do not treat baked image shadows as final albedo; rerun extraction with a tighter material crop if highlights/shadows pollute the maps."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "finishClass": "worn-composite", "texturePalette": ["#677157", "#383C3E", "#343639", "#373B3E", "#282B2D"], "proceduralTexture": "mottle", "clearcoat": {"base": 0.0, "variation": 0.0}, "clearcoatRoughness": {"base": 0.0, "variation": 0.0}, "transmission": {"base": 0.0, "variation": 0.0}, "ior": {"base": 1.5, "value": 1.5}, "envMapIntensity": 0.25, "referencePbr": {"version": "1.0", "sourceImage": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/crop-blued-steel.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.86, "estimatedFidelity": 0.86, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/blued-steel/blued-steel_albedo.png", "channel": "albedo", "source": "curated-procedural-map", "url": "blued-steel_albedo.png"}, "roughness": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/blued-steel/blued-steel_roughness.png", "channel": "roughness", "source": "curated-procedural-map", "url": "blued-steel_roughness.png"}, "height": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/blued-steel/blued-steel_height.png", "channel": "height", "source": "curated-procedural-map", "url": "blued-steel_height.png"}, "normal": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/blued-steel/blued-steel_normal.png", "channel": "normal", "source": "curated-procedural-map", "url": "blued-steel_normal.png"}, "ao": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/blued-steel/blued-steel_ao.png", "channel": "ao", "source": "curated-procedural-map", "url": "blued-steel_ao.png"}}, "diagnostics": {"sourceWidth": 300, "sourceHeight": 95, "mapSize": 1024, "cropBBoxPixels": {"x": 0, "y": 0, "width": 300, "height": 95}, "mask": {"backgroundColor": "#3C4237", "backgroundNoise": 48.929, "transparentPixelFraction": 0.0, "foregroundCoverage": 0.3067}, "mapStats": {"valueRange": 0.7155, "heightP90Gradient": 0.02752, "roughnessBase": 0.685, "roughnessVariation": 0.051, "normalStrength": 0.188, "blurRadius": 21}, "palette": ["#2A2E2F", "#4E5845", "#828C81", "#C5CACF", "#191C1F"]}, "warnings": ["single-image inverse rendering cannot prove true physical PBR; confidence is capped"], "appliedAs": "evidence-only", "note": "Maps served to the factory are curated seamless procedural maps authored from the extracted palette/scalars (raw crops tiled photo lighting into albedo). Extraction crops remain in pipeline/handgun/pbr/ as evidence."}},
    options
  );
  materialMap["bright-steel"] = createSculptMaterial(
    "bright-steel",
    {"id": "bright-steel", "name": "Worn bright steel", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#8f9296", "color": "#8f9296", "albedo": {"dominant": "#8f9296", "secondary": ["#7a7d82", "#a8abaf"], "samplingNotes": "Palette re-curated by visual review: raw crop palette was contaminated by white background / specular pixels (bright-steel crop backgroundNoise 353), which produced a white-gradient slide in the first material render.", "map": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/bright-steel/bright-steel_albedo.png", "channel": "albedo", "source": "curated-procedural-map", "url": "bright-steel_albedo.png"}}, "colorVariation": {"palette": ["#8f9296", "#7a7d82", "#a8abaf"], "pattern": "reference-derived pixel palette", "amplitude": 0.08, "heightCorrelation": 0.42}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.12, "role": "reference-derived broad albedo and height breakup"}, {"id": "meso", "frequency": 14.0, "amplitude": 0.27, "role": "reference-derived cracks, ridges, pores, grain, or leaf clusters"}, {"id": "micro", "frequency": 72.0, "amplitude": 0.124, "role": "reference-derived micro highlight breakup under grazing light"}], "roughness": {"base": 0.4, "variation": 0.08, "map": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/bright-steel/bright-steel_roughness.png", "channel": "roughness", "source": "curated-procedural-map", "url": "bright-steel_roughness.png"}, "localResponse": "reference-derived roughness estimate; cavities and textured zones trend rougher, bright highlights trend smoother"}, "metalness": {"base": 0.9, "variation": 0.05}, "normal": {"pattern": "reference-derived height-gradient normal map", "strength": 0.19, "map": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/bright-steel/bright-steel_normal.png", "channel": "normal", "source": "curated-procedural-map", "url": "bright-steel_normal.png"}, "heightSource": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/bright-steel/bright-steel_height.png", "channel": "height", "source": "curated-procedural-map", "url": "bright-steel_height.png"}, "space": "tangent"}, "bump": {"pattern": "reference-derived height field", "amplitude": 0.013, "map": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/bright-steel/bright-steel_height.png", "channel": "height", "source": "curated-procedural-map", "url": "bright-steel_height.png"}}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.38, "contactShadowBias": 0.35, "map": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/bright-steel/bright-steel_ao.png", "channel": "ao", "source": "curated-procedural-map", "url": "bright-steel_ao.png"}, "notes": "Reference-derived cavity estimate from local height minima; verify against grazing-light screenshot."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [{"id": "reference-pbr-pixel-evidence", "type": "material-map-evidence", "evidenceRefs": ["full-object"], "channels": ["albedo", "roughness", "height", "normal", "ambient-occlusion"], "notes": "Use generated maps as material evidence, then refine after browser screenshot comparison."}], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there.", "Reference-derived maps are estimates from image pixels; verify with neutral, grazing, and reference-matched renders.", "Do not treat baked image shadows as final albedo; rerun extraction with a tighter material crop if highlights/shadows pollute the maps."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "finishClass": "painted-metal", "texturePalette": ["#606053", "#3B4426", "#6D7470", "#262B2E", "#272C2F"], "proceduralTexture": "flat-clearcoat", "clearcoat": {"base": 0.0, "variation": 0.0}, "clearcoatRoughness": {"base": 0.05, "variation": 0.0}, "transmission": {"base": 0.0, "variation": 0.0}, "ior": {"base": 1.5, "value": 1.5}, "envMapIntensity": 0.5, "referencePbr": {"version": "1.0", "sourceImage": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/crop-bright-steel.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.86, "estimatedFidelity": 0.86, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/bright-steel/bright-steel_albedo.png", "channel": "albedo", "source": "curated-procedural-map", "url": "bright-steel_albedo.png"}, "roughness": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/bright-steel/bright-steel_roughness.png", "channel": "roughness", "source": "curated-procedural-map", "url": "bright-steel_roughness.png"}, "height": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/bright-steel/bright-steel_height.png", "channel": "height", "source": "curated-procedural-map", "url": "bright-steel_height.png"}, "normal": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/bright-steel/bright-steel_normal.png", "channel": "normal", "source": "curated-procedural-map", "url": "bright-steel_normal.png"}, "ao": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/bright-steel/bright-steel_ao.png", "channel": "ao", "source": "curated-procedural-map", "url": "bright-steel_ao.png"}}, "diagnostics": {"sourceWidth": 140, "sourceHeight": 65, "mapSize": 1024, "cropBBoxPixels": {"x": 0, "y": 7, "width": 140, "height": 58}, "mask": {"backgroundColor": "#FBFBF9", "backgroundNoise": 353.358, "transparentPixelFraction": 0.0, "foregroundCoverage": 0.6215}, "mapStats": {"valueRange": 0.3442, "heightP90Gradient": 0.02861, "roughnessBase": 0.695, "roughnessVariation": 0.059, "normalStrength": 0.19, "blurRadius": 21}, "palette": ["#282E31", "#3B3F29", "#6C7855", "#1C211C", "#4D563A"]}, "warnings": ["single-image inverse rendering cannot prove true physical PBR; confidence is capped"], "appliedAs": "evidence-only", "note": "Maps served to the factory are curated seamless procedural maps authored from the extracted palette/scalars (raw crops tiled photo lighting into albedo). Extraction crops remain in pipeline/handgun/pbr/ as evidence."}},
    options
  );
  materialMap["grip-composite"] = createSculptMaterial(
    "grip-composite",
    {"id": "grip-composite", "name": "Checkered polymer grip", "type": "standard", "shaderModel": "MeshStandardMaterial / PBR approximation", "baseColor": "#131315", "color": "#131315", "albedo": {"dominant": "#131315", "secondary": ["#0e0f0b", "#26262a", "#3c3b33"], "samplingNotes": "Palette re-curated by visual review: raw crop palette was contaminated by white background / specular pixels (bright-steel crop backgroundNoise 353), which produced a white-gradient slide in the first material render.", "map": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/grip-composite/grip-composite_albedo.png", "channel": "albedo", "source": "curated-procedural-map", "url": "grip-composite_albedo.png"}}, "colorVariation": {"palette": ["#131315", "#0e0f0b", "#26262a", "#3c3b33"], "pattern": "reference-derived pixel palette", "amplitude": 0.12, "heightCorrelation": 0.42}, "textureResolution": 1024, "textureProjection": {"mode": "uv", "repeat": [2.0, 2.0], "anisotropy": 8, "texelDensityIntent": "Preserve stable world/object-scale detail; do not stretch micro detail with component scale."}, "surfaceFrequencyBands": [{"id": "macro", "frequency": 2.0, "amplitude": 0.2, "role": "reference-derived broad albedo and height breakup"}, {"id": "meso", "frequency": 14.0, "amplitude": 0.168, "role": "reference-derived cracks, ridges, pores, grain, or leaf clusters"}, {"id": "micro", "frequency": 72.0, "amplitude": 0.065, "role": "reference-derived micro highlight breakup under grazing light"}], "roughness": {"base": 0.68, "variation": 0.08, "map": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/grip-composite/grip-composite_roughness.png", "channel": "roughness", "source": "curated-procedural-map", "url": "grip-composite_roughness.png"}, "localResponse": "reference-derived roughness estimate; cavities and textured zones trend rougher, bright highlights trend smoother"}, "metalness": {"base": 0.0, "variation": 0.05}, "normal": {"pattern": "reference-derived height-gradient normal map", "strength": 0.161, "map": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/grip-composite/grip-composite_normal.png", "channel": "normal", "source": "curated-procedural-map", "url": "grip-composite_normal.png"}, "heightSource": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/grip-composite/grip-composite_height.png", "channel": "height", "source": "curated-procedural-map", "url": "grip-composite_height.png"}, "space": "tangent"}, "bump": {"pattern": "reference-derived height field", "amplitude": 0.01, "map": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/grip-composite/grip-composite_height.png", "channel": "height", "source": "curated-procedural-map", "url": "grip-composite_height.png"}}, "displacement": {"pattern": "none", "amplitude": 0.0, "scale": 1.0, "silhouetteAffects": false}, "ambientOcclusion": {"cavityStrength": 0.38, "contactShadowBias": 0.35, "map": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/grip-composite/grip-composite_ao.png", "channel": "ao", "source": "curated-procedural-map", "url": "grip-composite_ao.png"}, "notes": "Reference-derived cavity estimate from local height minima; verify against grazing-light screenshot."}, "wear": {"edgeWear": 0.0, "scratches": [], "chips": []}, "dirt": {"amount": 0.0, "cavityBias": 0.0, "color": "#2F2A22"}, "localOverrides": [{"id": "reference-pbr-pixel-evidence", "type": "material-map-evidence", "evidenceRefs": ["full-object"], "channels": ["albedo", "roughness", "height", "normal", "ambient-occlusion"], "notes": "Use generated maps as material evidence, then refine after browser screenshot comparison."}], "shaderNotes": ["Prefer MeshPhysicalMaterial when clearcoat, sheen, transmission, or thin-surface response is observed; otherwise use MeshStandardMaterial-compatible PBR channels.", "Generate albedo, roughness, height/normal, and AO independently; never alias albedo into roughness.", "Use normal/bump/displacement only when they map to observed surface relief.", "Use displacement geometry when the observed relief changes the close-up silhouette; texture-only relief is insufficient there.", "Reference-derived maps are estimates from image pixels; verify with neutral, grazing, and reference-matched renders.", "Do not treat baked image shadows as final albedo; rerun extraction with a tighter material crop if highlights/shadows pollute the maps."], "notes": "Replace with image-derived color, roughness, noise, and edge-wear notes.", "finishClass": "worn-composite", "texturePalette": ["#181914", "#151716", "#171918", "#1B1C1C", "#6A6B67"], "proceduralTexture": "mottle", "clearcoat": {"base": 0.0, "variation": 0.0}, "clearcoatRoughness": {"base": 0.0, "variation": 0.0}, "transmission": {"base": 0.0, "variation": 0.0}, "ior": {"base": 1.5, "value": 1.5}, "envMapIntensity": 0.2, "referencePbr": {"version": "1.0", "sourceImage": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/crop-grip-composite.png", "extractor": "stage1_intake/extract_pbr_evidence.py", "method": "single-image pixel evidence with de-lighting estimate; not photogrammetry", "usable": true, "verdict": "pass", "confidence": 0.805, "estimatedFidelity": 0.805, "targetThreshold": 0.7, "hardLimit": "A single image cannot uniquely recover true albedo/roughness/normal/AO; maps are reference-derived estimates.", "maps": {"albedo": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/grip-composite/grip-composite_albedo.png", "channel": "albedo", "source": "curated-procedural-map", "url": "grip-composite_albedo.png"}, "roughness": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/grip-composite/grip-composite_roughness.png", "channel": "roughness", "source": "curated-procedural-map", "url": "grip-composite_roughness.png"}, "height": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/grip-composite/grip-composite_height.png", "channel": "height", "source": "curated-procedural-map", "url": "grip-composite_height.png"}, "normal": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/grip-composite/grip-composite_normal.png", "channel": "normal", "source": "curated-procedural-map", "url": "grip-composite_normal.png"}, "ao": {"path": "/home/user/inflow/3d-asset-gen/pipeline/handgun/pbr/grip-composite/grip-composite_ao.png", "channel": "ao", "source": "curated-procedural-map", "url": "grip-composite_ao.png"}}, "diagnostics": {"sourceWidth": 160, "sourceHeight": 160, "mapSize": 1024, "cropBBoxPixels": {"x": 0, "y": 0, "width": 160, "height": 160}, "mask": {"backgroundColor": "#1B1C19", "backgroundNoise": 20.322, "transparentPixelFraction": 0.0, "foregroundCoverage": 0.1591}, "mapStats": {"valueRange": 0.9502, "heightP90Gradient": 0.00433, "roughnessBase": 0.68, "roughnessVariation": 0.05, "normalStrength": 0.161, "blurRadius": 21}, "palette": ["#1A1B15", "#0E0F0B", "#F6F5F4", "#3C3B33", "#5F5E58"]}, "warnings": ["single-image inverse rendering cannot prove true physical PBR; confidence is capped", "low high-frequency detail weakens normal/roughness inference"], "appliedAs": "evidence-only", "note": "Maps served to the factory are curated seamless procedural maps authored from the extracted palette/scalars (raw crops tiled photo lighting into albedo). Extraction crops remain in pipeline/handgun/pbr/ as evidence."}},
    options
  );

  const nodes: Record<string, THREE.Object3D> = { root };
  const meshes: Record<string, THREE.Mesh> = {};
  const sockets: Record<string, THREE.Object3D> = {};
  const colliders: Record<string, unknown> = {};
  const destructionGroups: Record<string, THREE.Object3D[]> = {};

  const attachment_root_0 = null;
  const endpoint_root_0 = makeAttachmentEndpoint(attachment_root_0);
  const node_root_0 = new THREE.Group();
  node_root_0.name = "Hi-Power Handgun__pivot";
  if (endpoint_root_0) {
    node_root_0.position.copy(endpoint_root_0.start);
    node_root_0.rotation.set(0, 0, 0);
    node_root_0.scale.set(1, 1, 1);
  } else {
    node_root_0.position.set(0.0, -0.003, -0.001);
    node_root_0.rotation.set(0.0, 0.0, 0.0);
    node_root_0.scale.set(1.0, 1.0, 1.0);
  }
  node_root_0.userData.sculptComponent = {"id": "root", "name": "Hi-Power Handgun", "level": "macro", "role": "body", "importance": 1.0, "confidence": 0.85, "primitive": "extrude", "topologyClass": "assembled-solid", "topologyRationale": "Root is an assembly container, not a rendered volume; the generator emits a mesh for every component, so root carries a 2mm degenerate extrude hidden inside the frame web.", "geometryDescriptor": {"topologyIntent": "degenerate container stub; children carry all visible geometry", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "profile2D": {"points": [[-0.001, -0.001], [0.001, -0.001], [0.001, 0.001], [-0.001, 0.001]], "depth": 0.002}}, "parent": null, "attachment": null, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "meters", "confidence": 0.85}, "transform": {"position": [0.0, -0.003, -0.001], "rotation": [0, 0, 0], "scale": [1, 1, 1]}, "actionProfile": {"animationRole": "root", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.85}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [{"id": "muzzle-bore", "position": [-0.1005, 0.018, 0], "normal": [-1, 0, 0]}, {"id": "mag-release-bore", "position": [0.028, -0.014, 0.011], "normal": [0, 0, 1]}, {"id": "lanyard-boss", "position": [0.09, -0.088, 0], "normal": [0, -1, 0]}, {"id": "grip-screw-boss", "position": [0.071, -0.0475, 0.017], "normal": [0, 0, 1]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "root", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "frame-dust-cover", "detailRef": "frame-dust-cover", "description": "Short frame dust cover under rear half of slide; front half of the profile is slide-only", "kind": "reflectance-zone", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_root_0.userData.actionProfile = {"animationRole": "root", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.85}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [{"id": "muzzle-bore", "position": [-0.1005, 0.018, 0], "normal": [-1, 0, 0]}, {"id": "mag-release-bore", "position": [0.028, -0.014, 0.011], "normal": [0, 0, 1]}, {"id": "lanyard-boss", "position": [0.09, -0.088, 0], "normal": [0, -1, 0]}, {"id": "grip-screw-boss", "position": [0.071, -0.0475, 0.017], "normal": [0, 0, 1]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "root", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["root"] ?? root).add(node_root_0);
  nodes["root"] = node_root_0;
  const mesh_root_0Geometry = endpoint_root_0
    ? new THREE.CylinderGeometry(endpoint_root_0.endRadius, endpoint_root_0.baseRadius, endpoint_root_0.length, 32, 12)
    : buildExtrudeGeometry({"points": [[-0.001, -0.001], [0.001, -0.001], [0.001, 0.001], [-0.001, 0.001]], "depth": 0.002});
  const mesh_root_0 = new THREE.Mesh(
    mesh_root_0Geometry,
    materialMap["blued-steel"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_root_0.name = "Hi-Power Handgun";
  if (endpoint_root_0) {
    mesh_root_0.position.copy(endpoint_root_0.midpoint);
    mesh_root_0.quaternion.copy(endpoint_root_0.quaternion);
  }
  mesh_root_0.castShadow = options.castShadow ?? true;
  mesh_root_0.receiveShadow = options.receiveShadow ?? true;
  mesh_root_0.userData.sculptComponent = {"id": "root", "name": "Hi-Power Handgun", "level": "macro", "role": "body", "importance": 1.0, "confidence": 0.85, "primitive": "extrude", "topologyClass": "assembled-solid", "topologyRationale": "Root is an assembly container, not a rendered volume; the generator emits a mesh for every component, so root carries a 2mm degenerate extrude hidden inside the frame web.", "geometryDescriptor": {"topologyIntent": "degenerate container stub; children carry all visible geometry", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "profile2D": {"points": [[-0.001, -0.001], [0.001, -0.001], [0.001, 0.001], [-0.001, 0.001]], "depth": 0.002}}, "parent": null, "attachment": null, "dimensions": {"width": 1, "height": 1, "depth": 1, "units": "meters", "confidence": 0.85}, "transform": {"position": [0.0, -0.003, -0.001], "rotation": [0, 0, 0], "scale": [1, 1, 1]}, "actionProfile": {"animationRole": "root", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.85}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [{"id": "muzzle-bore", "position": [-0.1005, 0.018, 0], "normal": [-1, 0, 0]}, {"id": "mag-release-bore", "position": [0.028, -0.014, 0.011], "normal": [0, 0, 1]}, {"id": "lanyard-boss", "position": [0.09, -0.088, 0], "normal": [0, -1, 0]}, {"id": "grip-screw-boss", "position": [0.071, -0.0475, 0.017], "normal": [0, 0, 1]}], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "root", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "frame-dust-cover", "detailRef": "frame-dust-cover", "description": "Short frame dust cover under rear half of slide; front half of the profile is slide-only", "kind": "reflectance-zone", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_root_0.add(mesh_root_0);
  meshes["root"] = mesh_root_0;
  colliders["root"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["root"] ??= [];
  destructionGroups["root"].push(node_root_0);
  const socket_root_muzzle_bore_0 = new THREE.Object3D();
  socket_root_muzzle_bore_0.name = "muzzle-bore";
  socket_root_muzzle_bore_0.position.set(-0.1005, 0.018, 0.0);
  socket_root_muzzle_bore_0.rotation.set(0, 0, 0);
  socket_root_muzzle_bore_0.userData.socket = {"id": "muzzle-bore", "position": [-0.1005, 0.018, 0], "normal": [-1, 0, 0]};
  node_root_0.add(socket_root_muzzle_bore_0);
  sockets["root:muzzle-bore"] = socket_root_muzzle_bore_0;
  const socket_root_mag_release_bore_1 = new THREE.Object3D();
  socket_root_mag_release_bore_1.name = "mag-release-bore";
  socket_root_mag_release_bore_1.position.set(0.028, -0.014, 0.011);
  socket_root_mag_release_bore_1.rotation.set(0, 0, 0);
  socket_root_mag_release_bore_1.userData.socket = {"id": "mag-release-bore", "position": [0.028, -0.014, 0.011], "normal": [0, 0, 1]};
  node_root_0.add(socket_root_mag_release_bore_1);
  sockets["root:mag-release-bore"] = socket_root_mag_release_bore_1;
  const socket_root_lanyard_boss_2 = new THREE.Object3D();
  socket_root_lanyard_boss_2.name = "lanyard-boss";
  socket_root_lanyard_boss_2.position.set(0.09, -0.088, 0.0);
  socket_root_lanyard_boss_2.rotation.set(0, 0, 0);
  socket_root_lanyard_boss_2.userData.socket = {"id": "lanyard-boss", "position": [0.09, -0.088, 0], "normal": [0, -1, 0]};
  node_root_0.add(socket_root_lanyard_boss_2);
  sockets["root:lanyard-boss"] = socket_root_lanyard_boss_2;
  const socket_root_grip_screw_boss_3 = new THREE.Object3D();
  socket_root_grip_screw_boss_3.name = "grip-screw-boss";
  socket_root_grip_screw_boss_3.position.set(0.071, -0.0475, 0.017);
  socket_root_grip_screw_boss_3.rotation.set(0, 0, 0);
  socket_root_grip_screw_boss_3.userData.socket = {"id": "grip-screw-boss", "position": [0.071, -0.0475, 0.017], "normal": [0, 0, 1]};
  node_root_0.add(socket_root_grip_screw_boss_3);
  sockets["root:grip-screw-boss"] = socket_root_grip_screw_boss_3;

  const attachment_slide_1 = null;
  const endpoint_slide_1 = makeAttachmentEndpoint(attachment_slide_1);
  const node_slide_1 = new THREE.Group();
  node_slide_1.name = "Slide__pivot";
  if (endpoint_slide_1) {
    node_slide_1.position.copy(endpoint_slide_1.start);
    node_slide_1.rotation.set(0, 0, 0);
    node_slide_1.scale.set(1, 1, 1);
  } else {
    node_slide_1.position.set(-0.012, 0.016, 0.0);
    node_slide_1.rotation.set(0.0, 0.0, 0.0);
    node_slide_1.scale.set(0.176, 0.032, 0.023);
  }
  node_slide_1.userData.sculptComponent = {"id": "slide", "name": "Slide", "level": "macro", "role": "body", "importance": 1.0, "confidence": 0.85, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Full-length flat-faced rectangular slide volume; classic prismatic slide per shader-mapping evidence.", "geometryDescriptor": {"topologyIntent": "box for Slide", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "root", "attachment": null, "dimensions": {"width": 0.176, "height": 0.032, "depth": 0.023, "units": "meters", "confidence": 0.85}, "transform": {"position": [-0.012, 0.016, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "recoil-slide", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [1, 0, 0], "confidence": 0.85}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "slide", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "engraving-band", "detailRef": "engraving-band", "description": "Rollmark band along slide left flat; abstract shallow-relief band", "kind": "surface-relief", "evidenceRefs": ["full-object"]}, {"id": "slide-serrations", "detailRef": "slide-serrations", "description": "Vertical cocking serration array at slide rear, map-realized", "kind": "repetition-field", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_slide_1.userData.actionProfile = {"animationRole": "recoil-slide", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [1, 0, 0], "confidence": 0.85}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "slide", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["root"] ?? root).add(node_slide_1);
  nodes["slide"] = node_slide_1;
  const mesh_slide_1Geometry = endpoint_slide_1
    ? new THREE.CylinderGeometry(endpoint_slide_1.endRadius, endpoint_slide_1.baseRadius, endpoint_slide_1.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  const mesh_slide_1 = new THREE.Mesh(
    mesh_slide_1Geometry,
    materialMap["blued-steel"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_slide_1.name = "Slide";
  if (endpoint_slide_1) {
    mesh_slide_1.position.copy(endpoint_slide_1.midpoint);
    mesh_slide_1.quaternion.copy(endpoint_slide_1.quaternion);
  }
  mesh_slide_1.castShadow = options.castShadow ?? true;
  mesh_slide_1.receiveShadow = options.receiveShadow ?? true;
  mesh_slide_1.userData.sculptComponent = {"id": "slide", "name": "Slide", "level": "macro", "role": "body", "importance": 1.0, "confidence": 0.85, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Full-length flat-faced rectangular slide volume; classic prismatic slide per shader-mapping evidence.", "geometryDescriptor": {"topologyIntent": "box for Slide", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "root", "attachment": null, "dimensions": {"width": 0.176, "height": 0.032, "depth": 0.023, "units": "meters", "confidence": 0.85}, "transform": {"position": [-0.012, 0.016, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "recoil-slide", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [1, 0, 0], "confidence": 0.85}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "slide", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "engraving-band", "detailRef": "engraving-band", "description": "Rollmark band along slide left flat; abstract shallow-relief band", "kind": "surface-relief", "evidenceRefs": ["full-object"]}, {"id": "slide-serrations", "detailRef": "slide-serrations", "description": "Vertical cocking serration array at slide rear, map-realized", "kind": "repetition-field", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_slide_1.add(mesh_slide_1);
  meshes["slide"] = mesh_slide_1;
  colliders["slide"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["slide"] ??= [];
  destructionGroups["slide"].push(node_slide_1);

  const attachment_frame_2 = null;
  const endpoint_frame_2 = makeAttachmentEndpoint(attachment_frame_2);
  const node_frame_2 = new THREE.Group();
  node_frame_2.name = "Frame and grip__pivot";
  if (endpoint_frame_2) {
    node_frame_2.position.copy(endpoint_frame_2.start);
    node_frame_2.rotation.set(0, 0, 0);
    node_frame_2.scale.set(1, 1, 1);
  } else {
    node_frame_2.position.set(0.0, 0.0, -0.011);
    node_frame_2.rotation.set(0.0, 0.0, 0.0);
    node_frame_2.scale.set(1.0, 1.0, 1.0);
  }
  node_frame_2.userData.sculptComponent = {"id": "frame", "name": "Frame and grip", "level": "macro", "role": "body", "importance": 1.0, "confidence": 0.9, "primitive": "extrude", "topologyClass": "assembled-solid", "topologyRationale": "Frame profile traced from the reference silhouette itself (Moore contour + RDP simplify, 62 pts) below the slide line plus rear tang/hammer massing; guard through-hole traced from the enclosed background region. Evidence-derived, not hand-guessed.", "geometryDescriptor": {"topologyIntent": "Side-profile extrusion in meters, z-centered by -depth/2 offset.", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "profile2D": {"points": [[-0.08526, 0.0], [0.07425, 0.0], [0.07451, 0.03251], [0.07578, 0.03226], [0.07705, 0.02997], [0.0834, 0.03251], [0.08822, 0.0315], [0.09102, 0.02743], [0.09102, 0.02388], [0.08822, 0.02083], [0.08187, 0.0188], [0.08162, 0.00737], [0.0834, 0.00508], [0.08797, 0.00381], [0.08924, 0.00152], [0.08898, -0.00051], [0.08822, -0.00152], [0.08187, -0.0033], [0.07679, -0.00737], [0.07374, -0.01219], [0.07273, -0.01778], [0.07476, -0.02515], [0.08035, -0.03632], [0.08492, -0.04928], [0.09025, -0.07595], [0.0961, -0.07823], [0.09178, -0.07798], [0.08848, -0.07925], [0.08594, -0.08458], [0.0834, -0.08458], [0.0834, -0.08738], [0.08568, -0.09042], [0.09, -0.09246], [0.08848, -0.09322], [0.09457, -0.09322], [0.08822, -0.09423], [0.08492, -0.09296], [0.08111, -0.08839], [0.0806, -0.0823], [0.08009, -0.08331], [0.07755, -0.08382], [0.07628, -0.08611], [0.04784, -0.08585], [0.04199, -0.0823], [0.04072, -0.08103], [0.04072, -0.07899], [0.04301, -0.07696], [0.03539, -0.04013], [0.03412, -0.03658], [0.03006, -0.032], [0.0204, -0.02946], [-0.00093, -0.02946], [-0.00677, -0.02845], [-0.01236, -0.02464], [-0.01439, -0.02083], [-0.01617, -0.01143], [-0.01973, -0.00711], [-0.02328, -0.00533], [-0.0558, -0.0033], [-0.05707, -0.00127], [-0.06062, 0.0]], "holes": [[[-0.01312, -0.01448], [-0.0116, -0.01041], [-0.00906, -0.00787], [-0.00474, -0.00584], [0.00618, -0.00584], [0.01024, -0.00864], [0.01228, -0.0127], [0.01228, -0.01549], [0.01075, -0.01956], [0.0044, -0.02565], [-0.00271, -0.02565], [-0.00779, -0.02413], [-0.01236, -0.01956]]], "depth": 0.022}}, "parent": "root", "attachment": null, "dimensions": {"width": 0.148, "height": 0.0865, "depth": 0.022, "units": "meters", "confidence": 0.8}, "transform": {"position": [0, 0, -0.011], "rotation": [0, 0, 0], "scale": [1, 1, 1]}, "actionProfile": {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.8}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "frame", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_frame_2.userData.actionProfile = {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.8}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "frame", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["root"] ?? root).add(node_frame_2);
  nodes["frame"] = node_frame_2;
  const mesh_frame_2Geometry = endpoint_frame_2
    ? new THREE.CylinderGeometry(endpoint_frame_2.endRadius, endpoint_frame_2.baseRadius, endpoint_frame_2.length, 32, 12)
    : buildExtrudeGeometry({"points": [[-0.08526, 0.0], [0.07425, 0.0], [0.07451, 0.03251], [0.07578, 0.03226], [0.07705, 0.02997], [0.0834, 0.03251], [0.08822, 0.0315], [0.09102, 0.02743], [0.09102, 0.02388], [0.08822, 0.02083], [0.08187, 0.0188], [0.08162, 0.00737], [0.0834, 0.00508], [0.08797, 0.00381], [0.08924, 0.00152], [0.08898, -0.00051], [0.08822, -0.00152], [0.08187, -0.0033], [0.07679, -0.00737], [0.07374, -0.01219], [0.07273, -0.01778], [0.07476, -0.02515], [0.08035, -0.03632], [0.08492, -0.04928], [0.09025, -0.07595], [0.0961, -0.07823], [0.09178, -0.07798], [0.08848, -0.07925], [0.08594, -0.08458], [0.0834, -0.08458], [0.0834, -0.08738], [0.08568, -0.09042], [0.09, -0.09246], [0.08848, -0.09322], [0.09457, -0.09322], [0.08822, -0.09423], [0.08492, -0.09296], [0.08111, -0.08839], [0.0806, -0.0823], [0.08009, -0.08331], [0.07755, -0.08382], [0.07628, -0.08611], [0.04784, -0.08585], [0.04199, -0.0823], [0.04072, -0.08103], [0.04072, -0.07899], [0.04301, -0.07696], [0.03539, -0.04013], [0.03412, -0.03658], [0.03006, -0.032], [0.0204, -0.02946], [-0.00093, -0.02946], [-0.00677, -0.02845], [-0.01236, -0.02464], [-0.01439, -0.02083], [-0.01617, -0.01143], [-0.01973, -0.00711], [-0.02328, -0.00533], [-0.0558, -0.0033], [-0.05707, -0.00127], [-0.06062, 0.0]], "holes": [[[-0.01312, -0.01448], [-0.0116, -0.01041], [-0.00906, -0.00787], [-0.00474, -0.00584], [0.00618, -0.00584], [0.01024, -0.00864], [0.01228, -0.0127], [0.01228, -0.01549], [0.01075, -0.01956], [0.0044, -0.02565], [-0.00271, -0.02565], [-0.00779, -0.02413], [-0.01236, -0.01956]]], "depth": 0.022});
  const mesh_frame_2 = new THREE.Mesh(
    mesh_frame_2Geometry,
    materialMap["blued-steel"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_frame_2.name = "Frame and grip";
  if (endpoint_frame_2) {
    mesh_frame_2.position.copy(endpoint_frame_2.midpoint);
    mesh_frame_2.quaternion.copy(endpoint_frame_2.quaternion);
  }
  mesh_frame_2.castShadow = options.castShadow ?? true;
  mesh_frame_2.receiveShadow = options.receiveShadow ?? true;
  mesh_frame_2.userData.sculptComponent = {"id": "frame", "name": "Frame and grip", "level": "macro", "role": "body", "importance": 1.0, "confidence": 0.9, "primitive": "extrude", "topologyClass": "assembled-solid", "topologyRationale": "Frame profile traced from the reference silhouette itself (Moore contour + RDP simplify, 62 pts) below the slide line plus rear tang/hammer massing; guard through-hole traced from the enclosed background region. Evidence-derived, not hand-guessed.", "geometryDescriptor": {"topologyIntent": "Side-profile extrusion in meters, z-centered by -depth/2 offset.", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "profile2D": {"points": [[-0.08526, 0.0], [0.07425, 0.0], [0.07451, 0.03251], [0.07578, 0.03226], [0.07705, 0.02997], [0.0834, 0.03251], [0.08822, 0.0315], [0.09102, 0.02743], [0.09102, 0.02388], [0.08822, 0.02083], [0.08187, 0.0188], [0.08162, 0.00737], [0.0834, 0.00508], [0.08797, 0.00381], [0.08924, 0.00152], [0.08898, -0.00051], [0.08822, -0.00152], [0.08187, -0.0033], [0.07679, -0.00737], [0.07374, -0.01219], [0.07273, -0.01778], [0.07476, -0.02515], [0.08035, -0.03632], [0.08492, -0.04928], [0.09025, -0.07595], [0.0961, -0.07823], [0.09178, -0.07798], [0.08848, -0.07925], [0.08594, -0.08458], [0.0834, -0.08458], [0.0834, -0.08738], [0.08568, -0.09042], [0.09, -0.09246], [0.08848, -0.09322], [0.09457, -0.09322], [0.08822, -0.09423], [0.08492, -0.09296], [0.08111, -0.08839], [0.0806, -0.0823], [0.08009, -0.08331], [0.07755, -0.08382], [0.07628, -0.08611], [0.04784, -0.08585], [0.04199, -0.0823], [0.04072, -0.08103], [0.04072, -0.07899], [0.04301, -0.07696], [0.03539, -0.04013], [0.03412, -0.03658], [0.03006, -0.032], [0.0204, -0.02946], [-0.00093, -0.02946], [-0.00677, -0.02845], [-0.01236, -0.02464], [-0.01439, -0.02083], [-0.01617, -0.01143], [-0.01973, -0.00711], [-0.02328, -0.00533], [-0.0558, -0.0033], [-0.05707, -0.00127], [-0.06062, 0.0]], "holes": [[[-0.01312, -0.01448], [-0.0116, -0.01041], [-0.00906, -0.00787], [-0.00474, -0.00584], [0.00618, -0.00584], [0.01024, -0.00864], [0.01228, -0.0127], [0.01228, -0.01549], [0.01075, -0.01956], [0.0044, -0.02565], [-0.00271, -0.02565], [-0.00779, -0.02413], [-0.01236, -0.01956]]], "depth": 0.022}}, "parent": "root", "attachment": null, "dimensions": {"width": 0.148, "height": 0.0865, "depth": 0.022, "units": "meters", "confidence": 0.8}, "transform": {"position": [0, 0, -0.011], "rotation": [0, 0, 0], "scale": [1, 1, 1]}, "actionProfile": {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.8}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "frame", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "blockout", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_frame_2.add(mesh_frame_2);
  meshes["frame"] = mesh_frame_2;
  colliders["frame"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["frame"] ??= [];
  destructionGroups["frame"].push(node_frame_2);

  const attachment_trigger_guard_3 = null;
  const endpoint_trigger_guard_3 = makeAttachmentEndpoint(attachment_trigger_guard_3);
  const node_trigger_guard_3 = new THREE.Group();
  node_trigger_guard_3.name = "Trigger guard loop__pivot";
  if (endpoint_trigger_guard_3) {
    node_trigger_guard_3.position.copy(endpoint_trigger_guard_3.start);
    node_trigger_guard_3.rotation.set(0, 0, 0);
    node_trigger_guard_3.scale.set(1, 1, 1);
  } else {
    node_trigger_guard_3.position.set(0.0, -0.016, 0.0);
    node_trigger_guard_3.rotation.set(0.0, 0.0, 0.0);
    node_trigger_guard_3.scale.set(0.0367, 0.0311, 0.044);
  }
  node_trigger_guard_3.userData.sculptComponent = {"id": "trigger-guard", "name": "Trigger guard loop", "level": "meso", "role": "structure", "importance": 0.9, "confidence": 0.8, "primitive": "torus", "topologyClass": "assembled-solid", "topologyRationale": "Closed loop feature; torus per rings/loops shader mapping evidence.", "geometryDescriptor": {"topologyIntent": "torus for Trigger guard loop", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "torusTubeRatio": 0.3}, "parent": "root", "attachment": null, "dimensions": {"width": 0.0367, "height": 0.0311, "depth": 0.044, "units": "meters", "confidence": 0.8}, "transform": {"position": [0.0, -0.016, 0.0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.8}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "trigger-guard", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "trigger-guard-loop", "detailRef": "trigger-guard-loop", "description": "Rounded closed guard loop, strong negative space below frame", "kind": "silhouette-loop", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "structural-pass", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_trigger_guard_3.userData.actionProfile = {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.8}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "trigger-guard", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["root"] ?? root).add(node_trigger_guard_3);
  nodes["trigger-guard"] = node_trigger_guard_3;
  const mesh_trigger_guard_3Geometry = endpoint_trigger_guard_3
    ? new THREE.CylinderGeometry(endpoint_trigger_guard_3.endRadius, endpoint_trigger_guard_3.baseRadius, endpoint_trigger_guard_3.length, 32, 12)
    : new THREE.TorusGeometry(0.45, 0.135, 24, 96);
  const mesh_trigger_guard_3 = new THREE.Mesh(
    mesh_trigger_guard_3Geometry,
    materialMap["blued-steel"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_trigger_guard_3.name = "Trigger guard loop";
  if (endpoint_trigger_guard_3) {
    mesh_trigger_guard_3.position.copy(endpoint_trigger_guard_3.midpoint);
    mesh_trigger_guard_3.quaternion.copy(endpoint_trigger_guard_3.quaternion);
  }
  mesh_trigger_guard_3.castShadow = options.castShadow ?? true;
  mesh_trigger_guard_3.receiveShadow = options.receiveShadow ?? true;
  mesh_trigger_guard_3.userData.sculptComponent = {"id": "trigger-guard", "name": "Trigger guard loop", "level": "meso", "role": "structure", "importance": 0.9, "confidence": 0.8, "primitive": "torus", "topologyClass": "assembled-solid", "topologyRationale": "Closed loop feature; torus per rings/loops shader mapping evidence.", "geometryDescriptor": {"topologyIntent": "torus for Trigger guard loop", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "torusTubeRatio": 0.3}, "parent": "root", "attachment": null, "dimensions": {"width": 0.0367, "height": 0.0311, "depth": 0.044, "units": "meters", "confidence": 0.8}, "transform": {"position": [0.0, -0.016, 0.0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.8}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "trigger-guard", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "trigger-guard-loop", "detailRef": "trigger-guard-loop", "description": "Rounded closed guard loop, strong negative space below frame", "kind": "silhouette-loop", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "structural-pass", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_trigger_guard_3.add(mesh_trigger_guard_3);
  meshes["trigger-guard"] = mesh_trigger_guard_3;
  colliders["trigger-guard"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["trigger-guard"] ??= [];
  destructionGroups["trigger-guard"].push(node_trigger_guard_3);

  const attachment_trigger_4 = null;
  const endpoint_trigger_4 = makeAttachmentEndpoint(attachment_trigger_4);
  const node_trigger_4 = new THREE.Group();
  node_trigger_4.name = "Curved trigger blade__pivot";
  if (endpoint_trigger_4) {
    node_trigger_4.position.copy(endpoint_trigger_4.start);
    node_trigger_4.rotation.set(0, 0, 0);
    node_trigger_4.scale.set(1, 1, 1);
  } else {
    node_trigger_4.position.set(0.006, -0.02, -0.0025);
    node_trigger_4.rotation.set(0.0, 0.0, 0.0);
    node_trigger_4.scale.set(1.0, 1.0, 1.0);
  }
  node_trigger_4.userData.sculptComponent = {"id": "trigger", "name": "Curved trigger blade", "level": "meso", "role": "control", "importance": 0.85, "confidence": 0.8, "primitive": "extrude", "topologyClass": "assembled-solid", "topologyRationale": "Solid curved trigger blade (convex front face); flat-sided extruded profile.", "geometryDescriptor": {"topologyIntent": "extrude for Curved trigger blade", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "profile2D": {"points": [[-0.003, -0.0085], [0.0005, -0.008], [0.0035, -0.0045], [0.0045, 0.0005], [0.0035, 0.0055], [0.0005, 0.0085], [-0.003, 0.0085], [-0.0012, 0.004], [-0.0006, 0.0], [-0.0012, -0.004]], "depth": 0.005}}, "parent": "root", "attachment": null, "dimensions": {"width": 0.008, "height": 0.017, "depth": 0.005, "units": "meters", "confidence": 0.8}, "transform": {"position": [0.006, -0.02, -0.0025], "rotation": [0, 0, 0], "scale": [1, 1, 1]}, "actionProfile": {"animationRole": "trigger-pull", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.8}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "trigger", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "solid-curved-trigger", "detailRef": "solid-curved-trigger", "description": "Solid curved blade, no lightening holes", "kind": "identity-lever", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "structural-pass", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_trigger_4.userData.actionProfile = {"animationRole": "trigger-pull", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.8}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "trigger", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["root"] ?? root).add(node_trigger_4);
  nodes["trigger"] = node_trigger_4;
  const mesh_trigger_4Geometry = endpoint_trigger_4
    ? new THREE.CylinderGeometry(endpoint_trigger_4.endRadius, endpoint_trigger_4.baseRadius, endpoint_trigger_4.length, 32, 12)
    : buildExtrudeGeometry({"points": [[-0.003, -0.0085], [0.0005, -0.008], [0.0035, -0.0045], [0.0045, 0.0005], [0.0035, 0.0055], [0.0005, 0.0085], [-0.003, 0.0085], [-0.0012, 0.004], [-0.0006, 0.0], [-0.0012, -0.004]], "depth": 0.005});
  const mesh_trigger_4 = new THREE.Mesh(
    mesh_trigger_4Geometry,
    materialMap["blued-steel"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_trigger_4.name = "Curved trigger blade";
  if (endpoint_trigger_4) {
    mesh_trigger_4.position.copy(endpoint_trigger_4.midpoint);
    mesh_trigger_4.quaternion.copy(endpoint_trigger_4.quaternion);
  }
  mesh_trigger_4.castShadow = options.castShadow ?? true;
  mesh_trigger_4.receiveShadow = options.receiveShadow ?? true;
  mesh_trigger_4.userData.sculptComponent = {"id": "trigger", "name": "Curved trigger blade", "level": "meso", "role": "control", "importance": 0.85, "confidence": 0.8, "primitive": "extrude", "topologyClass": "assembled-solid", "topologyRationale": "Solid curved trigger blade (convex front face); flat-sided extruded profile.", "geometryDescriptor": {"topologyIntent": "extrude for Curved trigger blade", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "profile2D": {"points": [[-0.003, -0.0085], [0.0005, -0.008], [0.0035, -0.0045], [0.0045, 0.0005], [0.0035, 0.0055], [0.0005, 0.0085], [-0.003, 0.0085], [-0.0012, 0.004], [-0.0006, 0.0], [-0.0012, -0.004]], "depth": 0.005}}, "parent": "root", "attachment": null, "dimensions": {"width": 0.008, "height": 0.017, "depth": 0.005, "units": "meters", "confidence": 0.8}, "transform": {"position": [0.006, -0.02, -0.0025], "rotation": [0, 0, 0], "scale": [1, 1, 1]}, "actionProfile": {"animationRole": "trigger-pull", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.8}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "trigger", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "solid-curved-trigger", "detailRef": "solid-curved-trigger", "description": "Solid curved blade, no lightening holes", "kind": "identity-lever", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "structural-pass", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_trigger_4.add(mesh_trigger_4);
  meshes["trigger"] = mesh_trigger_4;
  colliders["trigger"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["trigger"] ??= [];
  destructionGroups["trigger"].push(node_trigger_4);

  const attachment_hammer_5 = null;
  const endpoint_hammer_5 = makeAttachmentEndpoint(attachment_hammer_5);
  const node_hammer_5 = new THREE.Group();
  node_hammer_5.name = "Spur hammer__pivot";
  if (endpoint_hammer_5) {
    node_hammer_5.position.copy(endpoint_hammer_5.start);
    node_hammer_5.rotation.set(0, 0, 0);
    node_hammer_5.scale.set(1, 1, 1);
  } else {
    node_hammer_5.position.set(0.076, 0.013, -0.0035);
    node_hammer_5.rotation.set(0.0, 0.0, 0.0);
    node_hammer_5.scale.set(1.0, 1.0, 1.0);
  }
  node_hammer_5.userData.sculptComponent = {"id": "hammer", "name": "Spur hammer", "level": "meso", "role": "control", "importance": 0.85, "confidence": 0.75, "primitive": "extrude", "topologyClass": "assembled-solid", "topologyRationale": "Curved spur silhouette behind slide rear; flat machined lever as extruded profile.", "geometryDescriptor": {"topologyIntent": "extrude for Spur hammer", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "profile2D": {"points": [[0.0, -0.004], [0.004, -0.002], [0.012, 0.004], [0.016, 0.01], [0.012, 0.013], [0.006, 0.011], [0.0, 0.006], [-0.003, 0.001]], "depth": 0.007}}, "parent": "root", "attachment": null, "dimensions": {"width": 0.019, "height": 0.017, "depth": 0.007, "units": "meters", "confidence": 0.75}, "transform": {"position": [0.076, 0.013, -0.0035], "rotation": [0, 0, 0], "scale": [1, 1, 1]}, "actionProfile": {"animationRole": "hammer-fall", "pivot": {"mode": "explicit", "localPosition": [0.0, -0.004, 0], "axis": [0, 0, 1], "confidence": 0.75}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "hammer", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "spur-hammer", "detailRef": "spur-hammer", "description": "Spur hammer reaching nearly slide-top height", "kind": "identity-lever", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "structural-pass", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_hammer_5.userData.actionProfile = {"animationRole": "hammer-fall", "pivot": {"mode": "explicit", "localPosition": [0.0, -0.004, 0], "axis": [0, 0, 1], "confidence": 0.75}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "hammer", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["root"] ?? root).add(node_hammer_5);
  nodes["hammer"] = node_hammer_5;
  const mesh_hammer_5Geometry = endpoint_hammer_5
    ? new THREE.CylinderGeometry(endpoint_hammer_5.endRadius, endpoint_hammer_5.baseRadius, endpoint_hammer_5.length, 32, 12)
    : buildExtrudeGeometry({"points": [[0.0, -0.004], [0.004, -0.002], [0.012, 0.004], [0.016, 0.01], [0.012, 0.013], [0.006, 0.011], [0.0, 0.006], [-0.003, 0.001]], "depth": 0.007});
  const mesh_hammer_5 = new THREE.Mesh(
    mesh_hammer_5Geometry,
    materialMap["blued-steel"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_hammer_5.name = "Spur hammer";
  if (endpoint_hammer_5) {
    mesh_hammer_5.position.copy(endpoint_hammer_5.midpoint);
    mesh_hammer_5.quaternion.copy(endpoint_hammer_5.quaternion);
  }
  mesh_hammer_5.castShadow = options.castShadow ?? true;
  mesh_hammer_5.receiveShadow = options.receiveShadow ?? true;
  mesh_hammer_5.userData.sculptComponent = {"id": "hammer", "name": "Spur hammer", "level": "meso", "role": "control", "importance": 0.85, "confidence": 0.75, "primitive": "extrude", "topologyClass": "assembled-solid", "topologyRationale": "Curved spur silhouette behind slide rear; flat machined lever as extruded profile.", "geometryDescriptor": {"topologyIntent": "extrude for Spur hammer", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "profile2D": {"points": [[0.0, -0.004], [0.004, -0.002], [0.012, 0.004], [0.016, 0.01], [0.012, 0.013], [0.006, 0.011], [0.0, 0.006], [-0.003, 0.001]], "depth": 0.007}}, "parent": "root", "attachment": null, "dimensions": {"width": 0.019, "height": 0.017, "depth": 0.007, "units": "meters", "confidence": 0.75}, "transform": {"position": [0.076, 0.013, -0.0035], "rotation": [0, 0, 0], "scale": [1, 1, 1]}, "actionProfile": {"animationRole": "hammer-fall", "pivot": {"mode": "explicit", "localPosition": [0.0, -0.004, 0], "axis": [0, 0, 1], "confidence": 0.75}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "hammer", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "spur-hammer", "detailRef": "spur-hammer", "description": "Spur hammer reaching nearly slide-top height", "kind": "identity-lever", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "structural-pass", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_hammer_5.add(mesh_hammer_5);
  meshes["hammer"] = mesh_hammer_5;
  colliders["hammer"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["hammer"] ??= [];
  destructionGroups["hammer"].push(node_hammer_5);

  const attachment_thumb_safety_6 = null;
  const endpoint_thumb_safety_6 = makeAttachmentEndpoint(attachment_thumb_safety_6);
  const node_thumb_safety_6 = new THREE.Group();
  node_thumb_safety_6.name = "Thumb safety lever__pivot";
  if (endpoint_thumb_safety_6) {
    node_thumb_safety_6.position.copy(endpoint_thumb_safety_6.start);
    node_thumb_safety_6.rotation.set(0, 0, 0);
    node_thumb_safety_6.scale.set(1, 1, 1);
  } else {
    node_thumb_safety_6.position.set(0.066, -0.001, 0.012);
    node_thumb_safety_6.rotation.set(0.0, 0.0, 0.0);
    node_thumb_safety_6.scale.set(0.014, 0.005, 0.005);
  }
  node_thumb_safety_6.userData.sculptComponent = {"id": "thumb-safety", "name": "Thumb safety lever", "level": "meso", "role": "control", "importance": 0.6, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Assembly of rigid machined solids joined at seams; flat-faced prismatic volume per reference silhouette.", "geometryDescriptor": {"topologyIntent": "box for Thumb safety lever", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "root", "attachment": null, "dimensions": {"width": 0.014, "height": 0.005, "depth": 0.005, "units": "meters", "confidence": 0.7}, "transform": {"position": [0.066, -0.001, 0.012], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "safety-toggle", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.7}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "thumb-safety", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "thumb-safety-lever", "detailRef": "thumb-safety-lever", "description": "Small safety lever at rear frame below slide", "kind": "identity-lever", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "structural-pass", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_thumb_safety_6.userData.actionProfile = {"animationRole": "safety-toggle", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.7}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "thumb-safety", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["root"] ?? root).add(node_thumb_safety_6);
  nodes["thumb-safety"] = node_thumb_safety_6;
  const mesh_thumb_safety_6Geometry = endpoint_thumb_safety_6
    ? new THREE.CylinderGeometry(endpoint_thumb_safety_6.endRadius, endpoint_thumb_safety_6.baseRadius, endpoint_thumb_safety_6.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  const mesh_thumb_safety_6 = new THREE.Mesh(
    mesh_thumb_safety_6Geometry,
    materialMap["blued-steel"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_thumb_safety_6.name = "Thumb safety lever";
  if (endpoint_thumb_safety_6) {
    mesh_thumb_safety_6.position.copy(endpoint_thumb_safety_6.midpoint);
    mesh_thumb_safety_6.quaternion.copy(endpoint_thumb_safety_6.quaternion);
  }
  mesh_thumb_safety_6.castShadow = options.castShadow ?? true;
  mesh_thumb_safety_6.receiveShadow = options.receiveShadow ?? true;
  mesh_thumb_safety_6.userData.sculptComponent = {"id": "thumb-safety", "name": "Thumb safety lever", "level": "meso", "role": "control", "importance": 0.6, "confidence": 0.7, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Assembly of rigid machined solids joined at seams; flat-faced prismatic volume per reference silhouette.", "geometryDescriptor": {"topologyIntent": "box for Thumb safety lever", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "root", "attachment": null, "dimensions": {"width": 0.014, "height": 0.005, "depth": 0.005, "units": "meters", "confidence": 0.7}, "transform": {"position": [0.066, -0.001, 0.012], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "safety-toggle", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.7}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "thumb-safety", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "thumb-safety-lever", "detailRef": "thumb-safety-lever", "description": "Small safety lever at rear frame below slide", "kind": "identity-lever", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "structural-pass", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_thumb_safety_6.add(mesh_thumb_safety_6);
  meshes["thumb-safety"] = mesh_thumb_safety_6;
  colliders["thumb-safety"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["thumb-safety"] ??= [];
  destructionGroups["thumb-safety"].push(node_thumb_safety_6);

  const attachment_slide_stop_7 = null;
  const endpoint_slide_stop_7 = makeAttachmentEndpoint(attachment_slide_stop_7);
  const node_slide_stop_7 = new THREE.Group();
  node_slide_stop_7.name = "Slide stop lever__pivot";
  if (endpoint_slide_stop_7) {
    node_slide_stop_7.position.copy(endpoint_slide_stop_7.start);
    node_slide_stop_7.rotation.set(0, 0, 0);
    node_slide_stop_7.scale.set(1, 1, 1);
  } else {
    node_slide_stop_7.position.set(0.012, -0.0035, 0.012);
    node_slide_stop_7.rotation.set(0.0, 0.0, 0.0);
    node_slide_stop_7.scale.set(0.03, 0.005, 0.004);
  }
  node_slide_stop_7.userData.sculptComponent = {"id": "slide-stop", "name": "Slide stop lever", "level": "meso", "role": "control", "importance": 0.65, "confidence": 0.75, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Assembly of rigid machined solids joined at seams; flat-faced prismatic volume per reference silhouette.", "geometryDescriptor": {"topologyIntent": "box for Slide stop lever", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "root", "attachment": null, "dimensions": {"width": 0.03, "height": 0.005, "depth": 0.004, "units": "meters", "confidence": 0.75}, "transform": {"position": [0.012, -0.0035, 0.012], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.75}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "slide-stop", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "slide-stop-lever", "detailRef": "slide-stop-lever", "description": "Long slide stop lever spanning above trigger guard", "kind": "identity-lever", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "structural-pass", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_slide_stop_7.userData.actionProfile = {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.75}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "slide-stop", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["root"] ?? root).add(node_slide_stop_7);
  nodes["slide-stop"] = node_slide_stop_7;
  const mesh_slide_stop_7Geometry = endpoint_slide_stop_7
    ? new THREE.CylinderGeometry(endpoint_slide_stop_7.endRadius, endpoint_slide_stop_7.baseRadius, endpoint_slide_stop_7.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  const mesh_slide_stop_7 = new THREE.Mesh(
    mesh_slide_stop_7Geometry,
    materialMap["blued-steel"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_slide_stop_7.name = "Slide stop lever";
  if (endpoint_slide_stop_7) {
    mesh_slide_stop_7.position.copy(endpoint_slide_stop_7.midpoint);
    mesh_slide_stop_7.quaternion.copy(endpoint_slide_stop_7.quaternion);
  }
  mesh_slide_stop_7.castShadow = options.castShadow ?? true;
  mesh_slide_stop_7.receiveShadow = options.receiveShadow ?? true;
  mesh_slide_stop_7.userData.sculptComponent = {"id": "slide-stop", "name": "Slide stop lever", "level": "meso", "role": "control", "importance": 0.65, "confidence": 0.75, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Assembly of rigid machined solids joined at seams; flat-faced prismatic volume per reference silhouette.", "geometryDescriptor": {"topologyIntent": "box for Slide stop lever", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "root", "attachment": null, "dimensions": {"width": 0.03, "height": 0.005, "depth": 0.004, "units": "meters", "confidence": 0.75}, "transform": {"position": [0.012, -0.0035, 0.012], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.75}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "slide-stop", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "slide-stop-lever", "detailRef": "slide-stop-lever", "description": "Long slide stop lever spanning above trigger guard", "kind": "identity-lever", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "structural-pass", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_slide_stop_7.add(mesh_slide_stop_7);
  meshes["slide-stop"] = mesh_slide_stop_7;
  colliders["slide-stop"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["slide-stop"] ??= [];
  destructionGroups["slide-stop"].push(node_slide_stop_7);

  const attachment_rear_sight_8 = null;
  const endpoint_rear_sight_8 = makeAttachmentEndpoint(attachment_rear_sight_8);
  const node_rear_sight_8 = new THREE.Group();
  node_rear_sight_8.name = "Fixed rear sight__pivot";
  if (endpoint_rear_sight_8) {
    node_rear_sight_8.position.copy(endpoint_rear_sight_8.start);
    node_rear_sight_8.rotation.set(0, 0, 0);
    node_rear_sight_8.scale.set(1, 1, 1);
  } else {
    node_rear_sight_8.position.set(0.06, 0.034, 0.0);
    node_rear_sight_8.rotation.set(0.0, 0.0, 0.0);
    node_rear_sight_8.scale.set(0.012, 0.004, 0.018);
  }
  node_rear_sight_8.userData.sculptComponent = {"id": "rear-sight", "name": "Fixed rear sight", "level": "meso", "role": "structure", "importance": 0.75, "confidence": 0.8, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Assembly of rigid machined solids joined at seams; flat-faced prismatic volume per reference silhouette.", "geometryDescriptor": {"topologyIntent": "box for Fixed rear sight", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "root", "attachment": null, "dimensions": {"width": 0.012, "height": 0.004, "depth": 0.018, "units": "meters", "confidence": 0.8}, "transform": {"position": [0.06, 0.034, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.8}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rear-sight", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "fixed-rear-sight", "detailRef": "fixed-rear-sight", "description": "Low fixed notch rear sight block", "kind": "identity-block", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "structural-pass", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_rear_sight_8.userData.actionProfile = {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.8}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rear-sight", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["root"] ?? root).add(node_rear_sight_8);
  nodes["rear-sight"] = node_rear_sight_8;
  const mesh_rear_sight_8Geometry = endpoint_rear_sight_8
    ? new THREE.CylinderGeometry(endpoint_rear_sight_8.endRadius, endpoint_rear_sight_8.baseRadius, endpoint_rear_sight_8.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  const mesh_rear_sight_8 = new THREE.Mesh(
    mesh_rear_sight_8Geometry,
    materialMap["blued-steel"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_rear_sight_8.name = "Fixed rear sight";
  if (endpoint_rear_sight_8) {
    mesh_rear_sight_8.position.copy(endpoint_rear_sight_8.midpoint);
    mesh_rear_sight_8.quaternion.copy(endpoint_rear_sight_8.quaternion);
  }
  mesh_rear_sight_8.castShadow = options.castShadow ?? true;
  mesh_rear_sight_8.receiveShadow = options.receiveShadow ?? true;
  mesh_rear_sight_8.userData.sculptComponent = {"id": "rear-sight", "name": "Fixed rear sight", "level": "meso", "role": "structure", "importance": 0.75, "confidence": 0.8, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Assembly of rigid machined solids joined at seams; flat-faced prismatic volume per reference silhouette.", "geometryDescriptor": {"topologyIntent": "box for Fixed rear sight", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "root", "attachment": null, "dimensions": {"width": 0.012, "height": 0.004, "depth": 0.018, "units": "meters", "confidence": 0.8}, "transform": {"position": [0.06, 0.034, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.8}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "rear-sight", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "fixed-rear-sight", "detailRef": "fixed-rear-sight", "description": "Low fixed notch rear sight block", "kind": "identity-block", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "structural-pass", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_rear_sight_8.add(mesh_rear_sight_8);
  meshes["rear-sight"] = mesh_rear_sight_8;
  colliders["rear-sight"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["rear-sight"] ??= [];
  destructionGroups["rear-sight"].push(node_rear_sight_8);

  const attachment_front_sight_9 = null;
  const endpoint_front_sight_9 = makeAttachmentEndpoint(attachment_front_sight_9);
  const node_front_sight_9 = new THREE.Group();
  node_front_sight_9.name = "Front sight blade__pivot";
  if (endpoint_front_sight_9) {
    node_front_sight_9.position.copy(endpoint_front_sight_9.start);
    node_front_sight_9.rotation.set(0, 0, 0);
    node_front_sight_9.scale.set(1, 1, 1);
  } else {
    node_front_sight_9.position.set(-0.092, 0.034, 0.0);
    node_front_sight_9.rotation.set(0.0, 0.0, 0.0);
    node_front_sight_9.scale.set(0.005, 0.004, 0.003);
  }
  node_front_sight_9.userData.sculptComponent = {"id": "front-sight", "name": "Front sight blade", "level": "micro", "role": "structure", "importance": 0.7, "confidence": 0.8, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Assembly of rigid machined solids joined at seams; flat-faced prismatic volume per reference silhouette.", "geometryDescriptor": {"topologyIntent": "box for Front sight blade", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "root", "attachment": null, "dimensions": {"width": 0.005, "height": 0.004, "depth": 0.003, "units": "meters", "confidence": 0.8}, "transform": {"position": [-0.092, 0.034, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.8}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "front-sight", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "front-sight-blade", "detailRef": "front-sight-blade", "description": "Small front blade at muzzle end of slide top", "kind": "identity-block", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "form-refinement", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_front_sight_9.userData.actionProfile = {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.8}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "front-sight", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["root"] ?? root).add(node_front_sight_9);
  nodes["front-sight"] = node_front_sight_9;
  const mesh_front_sight_9Geometry = endpoint_front_sight_9
    ? new THREE.CylinderGeometry(endpoint_front_sight_9.endRadius, endpoint_front_sight_9.baseRadius, endpoint_front_sight_9.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  const mesh_front_sight_9 = new THREE.Mesh(
    mesh_front_sight_9Geometry,
    materialMap["blued-steel"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_front_sight_9.name = "Front sight blade";
  if (endpoint_front_sight_9) {
    mesh_front_sight_9.position.copy(endpoint_front_sight_9.midpoint);
    mesh_front_sight_9.quaternion.copy(endpoint_front_sight_9.quaternion);
  }
  mesh_front_sight_9.castShadow = options.castShadow ?? true;
  mesh_front_sight_9.receiveShadow = options.receiveShadow ?? true;
  mesh_front_sight_9.userData.sculptComponent = {"id": "front-sight", "name": "Front sight blade", "level": "micro", "role": "structure", "importance": 0.7, "confidence": 0.8, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Assembly of rigid machined solids joined at seams; flat-faced prismatic volume per reference silhouette.", "geometryDescriptor": {"topologyIntent": "box for Front sight blade", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "root", "attachment": null, "dimensions": {"width": 0.005, "height": 0.004, "depth": 0.003, "units": "meters", "confidence": 0.8}, "transform": {"position": [-0.092, 0.034, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.8}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "front-sight", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "front-sight-blade", "detailRef": "front-sight-blade", "description": "Small front blade at muzzle end of slide top", "kind": "identity-block", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "form-refinement", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_front_sight_9.add(mesh_front_sight_9);
  meshes["front-sight"] = mesh_front_sight_9;
  colliders["front-sight"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["front-sight"] ??= [];
  destructionGroups["front-sight"].push(node_front_sight_9);

  const attachment_grip_panel_left_10 = null;
  const endpoint_grip_panel_left_10 = makeAttachmentEndpoint(attachment_grip_panel_left_10);
  const node_grip_panel_left_10 = new THREE.Group();
  node_grip_panel_left_10.name = "Left grip panel__pivot";
  if (endpoint_grip_panel_left_10) {
    node_grip_panel_left_10.position.copy(endpoint_grip_panel_left_10.start);
    node_grip_panel_left_10.rotation.set(0, 0, 0);
    node_grip_panel_left_10.scale.set(1, 1, 1);
  } else {
    node_grip_panel_left_10.position.set(0.07, -0.046, 0.014);
    node_grip_panel_left_10.rotation.set(0.0, 0.0, 0.17);
    node_grip_panel_left_10.scale.set(0.031, 0.054, 0.006);
  }
  node_grip_panel_left_10.userData.sculptComponent = {"id": "grip-panel-left", "name": "Left grip panel", "level": "meso", "role": "cover", "importance": 0.85, "confidence": 0.85, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Flat checkered scale following grip rake; thin beveled box panel.", "geometryDescriptor": {"topologyIntent": "box for Left grip panel", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "root", "attachment": null, "dimensions": {"width": 0.031, "height": 0.054, "depth": 0.006, "units": "meters", "confidence": 0.85}, "transform": {"position": [0.07, -0.046, 0.014], "rotation": [0, 0, 0.17]}, "actionProfile": {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.85}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "grip-panel-left", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "grip-composite", "materialLayers": ["grip-composite"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "checkered-grip-panel", "detailRef": "checkered-grip-panel", "description": "Black diamond-checkered polymer panel", "kind": "repetition-field", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.68, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "knurl-diamond", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "diamond checkering field"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "structural-pass", "colorMaterialRecipe": {"dominantAlbedo": "rgba(18, 18, 20, 1.0)", "secondaryAlbedo": "rgba(48, 48, 52, 1.0)", "materialClass": "rubber", "materialClassConfidence": 0.8, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(18, 18, 20, 1.0)"}, {"pos": 1.0, "color": "rgba(48, 48, 52, 1.0)"}]}}};
  node_grip_panel_left_10.userData.actionProfile = {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.85}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "grip-panel-left", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["root"] ?? root).add(node_grip_panel_left_10);
  nodes["grip-panel-left"] = node_grip_panel_left_10;
  const mesh_grip_panel_left_10Geometry = endpoint_grip_panel_left_10
    ? new THREE.CylinderGeometry(endpoint_grip_panel_left_10.endRadius, endpoint_grip_panel_left_10.baseRadius, endpoint_grip_panel_left_10.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  const mesh_grip_panel_left_10 = new THREE.Mesh(
    mesh_grip_panel_left_10Geometry,
    materialMap["grip-composite"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_grip_panel_left_10.name = "Left grip panel";
  if (endpoint_grip_panel_left_10) {
    mesh_grip_panel_left_10.position.copy(endpoint_grip_panel_left_10.midpoint);
    mesh_grip_panel_left_10.quaternion.copy(endpoint_grip_panel_left_10.quaternion);
  }
  mesh_grip_panel_left_10.castShadow = options.castShadow ?? true;
  mesh_grip_panel_left_10.receiveShadow = options.receiveShadow ?? true;
  mesh_grip_panel_left_10.userData.sculptComponent = {"id": "grip-panel-left", "name": "Left grip panel", "level": "meso", "role": "cover", "importance": 0.85, "confidence": 0.85, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Flat checkered scale following grip rake; thin beveled box panel.", "geometryDescriptor": {"topologyIntent": "box for Left grip panel", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "root", "attachment": null, "dimensions": {"width": 0.031, "height": 0.054, "depth": 0.006, "units": "meters", "confidence": 0.85}, "transform": {"position": [0.07, -0.046, 0.014], "rotation": [0, 0, 0.17]}, "actionProfile": {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.85}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "grip-panel-left", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "grip-composite", "materialLayers": ["grip-composite"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "checkered-grip-panel", "detailRef": "checkered-grip-panel", "description": "Black diamond-checkered polymer panel", "kind": "repetition-field", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.68, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "knurl-diamond", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "diamond checkering field"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "structural-pass", "colorMaterialRecipe": {"dominantAlbedo": "rgba(18, 18, 20, 1.0)", "secondaryAlbedo": "rgba(48, 48, 52, 1.0)", "materialClass": "rubber", "materialClassConfidence": 0.8, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(18, 18, 20, 1.0)"}, {"pos": 1.0, "color": "rgba(48, 48, 52, 1.0)"}]}}};
  node_grip_panel_left_10.add(mesh_grip_panel_left_10);
  meshes["grip-panel-left"] = mesh_grip_panel_left_10;
  colliders["grip-panel-left"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["grip-panel-left"] ??= [];
  destructionGroups["grip-panel-left"].push(node_grip_panel_left_10);

  const attachment_grip_panel_right_11 = null;
  const endpoint_grip_panel_right_11 = makeAttachmentEndpoint(attachment_grip_panel_right_11);
  const node_grip_panel_right_11 = new THREE.Group();
  node_grip_panel_right_11.name = "Right grip panel (mirrored, unobserved)__pivot";
  if (endpoint_grip_panel_right_11) {
    node_grip_panel_right_11.position.copy(endpoint_grip_panel_right_11.start);
    node_grip_panel_right_11.rotation.set(0, 0, 0);
    node_grip_panel_right_11.scale.set(1, 1, 1);
  } else {
    node_grip_panel_right_11.position.set(0.07, -0.046, -0.014);
    node_grip_panel_right_11.rotation.set(0.0, 0.0, 0.17);
    node_grip_panel_right_11.scale.set(0.031, 0.054, 0.006);
  }
  node_grip_panel_right_11.userData.sculptComponent = {"id": "grip-panel-right", "name": "Right grip panel (mirrored, unobserved)", "level": "meso", "role": "cover", "importance": 0.5, "confidence": 0.4, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Mirror of observed left panel; right side unobserved in single view.", "geometryDescriptor": {"topologyIntent": "box for Right grip panel (mirrored, unobserved)", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "root", "attachment": null, "dimensions": {"width": 0.031, "height": 0.054, "depth": 0.006, "units": "meters", "confidence": 0.4}, "transform": {"position": [0.07, -0.046, -0.014], "rotation": [0, 0, 0.17]}, "actionProfile": {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.4}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "grip-panel-right", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "grip-composite", "materialLayers": ["grip-composite"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.68, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "knurl-diamond", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "diamond checkering field"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "structural-pass", "colorMaterialRecipe": {"dominantAlbedo": "rgba(18, 18, 20, 1.0)", "secondaryAlbedo": "rgba(48, 48, 52, 1.0)", "materialClass": "rubber", "materialClassConfidence": 0.8, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(18, 18, 20, 1.0)"}, {"pos": 1.0, "color": "rgba(48, 48, 52, 1.0)"}]}}};
  node_grip_panel_right_11.userData.actionProfile = {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.4}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "grip-panel-right", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["root"] ?? root).add(node_grip_panel_right_11);
  nodes["grip-panel-right"] = node_grip_panel_right_11;
  const mesh_grip_panel_right_11Geometry = endpoint_grip_panel_right_11
    ? new THREE.CylinderGeometry(endpoint_grip_panel_right_11.endRadius, endpoint_grip_panel_right_11.baseRadius, endpoint_grip_panel_right_11.length, 32, 12)
    : new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
  const mesh_grip_panel_right_11 = new THREE.Mesh(
    mesh_grip_panel_right_11Geometry,
    materialMap["grip-composite"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_grip_panel_right_11.name = "Right grip panel (mirrored, unobserved)";
  if (endpoint_grip_panel_right_11) {
    mesh_grip_panel_right_11.position.copy(endpoint_grip_panel_right_11.midpoint);
    mesh_grip_panel_right_11.quaternion.copy(endpoint_grip_panel_right_11.quaternion);
  }
  mesh_grip_panel_right_11.castShadow = options.castShadow ?? true;
  mesh_grip_panel_right_11.receiveShadow = options.receiveShadow ?? true;
  mesh_grip_panel_right_11.userData.sculptComponent = {"id": "grip-panel-right", "name": "Right grip panel (mirrored, unobserved)", "level": "meso", "role": "cover", "importance": 0.5, "confidence": 0.4, "primitive": "box", "topologyClass": "assembled-solid", "topologyRationale": "Mirror of observed left panel; right side unobserved in single view.", "geometryDescriptor": {"topologyIntent": "box for Right grip panel (mirrored, unobserved)", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "root", "attachment": null, "dimensions": {"width": 0.031, "height": 0.054, "depth": 0.006, "units": "meters", "confidence": 0.4}, "transform": {"position": [0.07, -0.046, -0.014], "rotation": [0, 0, 0.17]}, "actionProfile": {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.4}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "grip-panel-right", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "grip-composite", "materialLayers": ["grip-composite"], "deformations": [], "joints": [], "seams": [], "localFeatures": [], "surfaceDetail": {"macroRoughness": 0.68, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "knurl-diamond", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "diamond checkering field"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "structural-pass", "colorMaterialRecipe": {"dominantAlbedo": "rgba(18, 18, 20, 1.0)", "secondaryAlbedo": "rgba(48, 48, 52, 1.0)", "materialClass": "rubber", "materialClassConfidence": 0.8, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(18, 18, 20, 1.0)"}, {"pos": 1.0, "color": "rgba(48, 48, 52, 1.0)"}]}}};
  node_grip_panel_right_11.add(mesh_grip_panel_right_11);
  meshes["grip-panel-right"] = mesh_grip_panel_right_11;
  colliders["grip-panel-right"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["grip-panel-right"] ??= [];
  destructionGroups["grip-panel-right"].push(node_grip_panel_right_11);

  const attachment_lanyard_ring_12 = null;
  const endpoint_lanyard_ring_12 = makeAttachmentEndpoint(attachment_lanyard_ring_12);
  const node_lanyard_ring_12 = new THREE.Group();
  node_lanyard_ring_12.name = "Lanyard ring__pivot";
  if (endpoint_lanyard_ring_12) {
    node_lanyard_ring_12.position.copy(endpoint_lanyard_ring_12.start);
    node_lanyard_ring_12.rotation.set(0, 0, 0);
    node_lanyard_ring_12.scale.set(1, 1, 1);
  } else {
    node_lanyard_ring_12.position.set(0.0936, -0.0862, 0.0);
    node_lanyard_ring_12.rotation.set(0.0, 0.0, 0.0);
    node_lanyard_ring_12.scale.set(0.0144, 0.0144, 0.011);
  }
  node_lanyard_ring_12.userData.sculptComponent = {"id": "lanyard-ring", "name": "Lanyard ring", "level": "micro", "role": "structure", "importance": 0.6, "confidence": 0.75, "primitive": "torus", "topologyClass": "assembled-solid", "topologyRationale": "Free-hanging circular wire ring at butt; torus per rings/loops mapping.", "geometryDescriptor": {"topologyIntent": "torus for Lanyard ring", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "torusTubeRatio": 0.25}, "parent": "root", "attachment": null, "dimensions": {"width": 0.0144, "height": 0.0144, "depth": 0.011, "units": "meters", "confidence": 0.75}, "transform": {"position": [0.0936, -0.0862, 0.0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.75}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "lanyard-ring", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "lanyard-ring", "detailRef": "lanyard-ring", "description": "Wire lanyard ring hanging at left rear butt corner", "kind": "identity-loop", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "form-refinement", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_lanyard_ring_12.userData.actionProfile = {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.75}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "lanyard-ring", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["root"] ?? root).add(node_lanyard_ring_12);
  nodes["lanyard-ring"] = node_lanyard_ring_12;
  const mesh_lanyard_ring_12Geometry = endpoint_lanyard_ring_12
    ? new THREE.CylinderGeometry(endpoint_lanyard_ring_12.endRadius, endpoint_lanyard_ring_12.baseRadius, endpoint_lanyard_ring_12.length, 32, 12)
    : new THREE.TorusGeometry(0.45, 0.1125, 24, 96);
  const mesh_lanyard_ring_12 = new THREE.Mesh(
    mesh_lanyard_ring_12Geometry,
    materialMap["blued-steel"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_lanyard_ring_12.name = "Lanyard ring";
  if (endpoint_lanyard_ring_12) {
    mesh_lanyard_ring_12.position.copy(endpoint_lanyard_ring_12.midpoint);
    mesh_lanyard_ring_12.quaternion.copy(endpoint_lanyard_ring_12.quaternion);
  }
  mesh_lanyard_ring_12.castShadow = options.castShadow ?? true;
  mesh_lanyard_ring_12.receiveShadow = options.receiveShadow ?? true;
  mesh_lanyard_ring_12.userData.sculptComponent = {"id": "lanyard-ring", "name": "Lanyard ring", "level": "micro", "role": "structure", "importance": 0.6, "confidence": 0.75, "primitive": "torus", "topologyClass": "assembled-solid", "topologyRationale": "Free-hanging circular wire ring at butt; torus per rings/loops mapping.", "geometryDescriptor": {"topologyIntent": "torus for Lanyard ring", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry", "torusTubeRatio": 0.25}, "parent": "root", "attachment": null, "dimensions": {"width": 0.0144, "height": 0.0144, "depth": 0.011, "units": "meters", "confidence": 0.75}, "transform": {"position": [0.0936, -0.0862, 0.0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.75}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "lanyard-ring", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "lanyard-ring", "detailRef": "lanyard-ring", "description": "Wire lanyard ring hanging at left rear butt corner", "kind": "identity-loop", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "form-refinement", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_lanyard_ring_12.add(mesh_lanyard_ring_12);
  meshes["lanyard-ring"] = mesh_lanyard_ring_12;
  colliders["lanyard-ring"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["lanyard-ring"] ??= [];
  destructionGroups["lanyard-ring"].push(node_lanyard_ring_12);

  const attachment_barrel_muzzle_13 = {"parentId": "root", "parentSocket": "muzzle-bore", "localStart": [-0.088, 0.018, 0], "localEnd": [-0.1008, 0.018, 0], "contactNormal": [0, 0, 1], "contactType": "socket-insert", "embedDepth": 0.004, "overlap": 0.004, "gapTolerance": 0.0005, "baseRadius": 0.0055, "endRadius": 0.0055};
  const endpoint_barrel_muzzle_13 = makeAttachmentEndpoint(attachment_barrel_muzzle_13);
  const node_barrel_muzzle_13 = new THREE.Group();
  node_barrel_muzzle_13.name = "Barrel muzzle__pivot";
  if (endpoint_barrel_muzzle_13) {
    node_barrel_muzzle_13.position.copy(endpoint_barrel_muzzle_13.start);
    node_barrel_muzzle_13.rotation.set(0, 0, 0);
    node_barrel_muzzle_13.scale.set(1, 1, 1);
  } else {
    node_barrel_muzzle_13.position.set(-0.088, 0.018, 0.0);
    node_barrel_muzzle_13.rotation.set(0.0, 0.0, 0.0);
    node_barrel_muzzle_13.scale.set(0.011, 0.01, 0.011);
  }
  node_barrel_muzzle_13.userData.sculptComponent = {"id": "barrel-muzzle", "name": "Barrel muzzle", "level": "meso", "role": "structure", "importance": 0.8, "confidence": 0.8, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "Cylindrical machined member modeled as an endpoint strut between anchor points.", "geometryDescriptor": {"topologyIntent": "cylinder for Barrel muzzle", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "muzzle-bore", "localStart": [-0.088, 0.018, 0], "localEnd": [-0.1008, 0.018, 0], "contactNormal": [0, 0, 1], "contactType": "socket-insert", "embedDepth": 0.004, "overlap": 0.004, "gapTolerance": 0.0005, "baseRadius": 0.0055, "endRadius": 0.0055}, "dimensions": {"width": 0.011, "height": 0.01, "depth": 0.011, "units": "meters", "confidence": 0.8}, "transform": {"position": [-0.088, 0.018, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.8}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "barrel-muzzle", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "muzzle-crown", "detailRef": "muzzle-crown", "description": "Barrel muzzle face in slide nose", "kind": "identity-block", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "structural-pass", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_barrel_muzzle_13.userData.actionProfile = {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.8}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "barrel-muzzle", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["root"] ?? root).add(node_barrel_muzzle_13);
  nodes["barrel-muzzle"] = node_barrel_muzzle_13;
  const mesh_barrel_muzzle_13Geometry = endpoint_barrel_muzzle_13
    ? new THREE.CylinderGeometry(endpoint_barrel_muzzle_13.endRadius, endpoint_barrel_muzzle_13.baseRadius, endpoint_barrel_muzzle_13.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  const mesh_barrel_muzzle_13 = new THREE.Mesh(
    mesh_barrel_muzzle_13Geometry,
    materialMap["blued-steel"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_barrel_muzzle_13.name = "Barrel muzzle";
  if (endpoint_barrel_muzzle_13) {
    mesh_barrel_muzzle_13.position.copy(endpoint_barrel_muzzle_13.midpoint);
    mesh_barrel_muzzle_13.quaternion.copy(endpoint_barrel_muzzle_13.quaternion);
  }
  mesh_barrel_muzzle_13.castShadow = options.castShadow ?? true;
  mesh_barrel_muzzle_13.receiveShadow = options.receiveShadow ?? true;
  mesh_barrel_muzzle_13.userData.sculptComponent = {"id": "barrel-muzzle", "name": "Barrel muzzle", "level": "meso", "role": "structure", "importance": 0.8, "confidence": 0.8, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "Cylindrical machined member modeled as an endpoint strut between anchor points.", "geometryDescriptor": {"topologyIntent": "cylinder for Barrel muzzle", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "muzzle-bore", "localStart": [-0.088, 0.018, 0], "localEnd": [-0.1008, 0.018, 0], "contactNormal": [0, 0, 1], "contactType": "socket-insert", "embedDepth": 0.004, "overlap": 0.004, "gapTolerance": 0.0005, "baseRadius": 0.0055, "endRadius": 0.0055}, "dimensions": {"width": 0.011, "height": 0.01, "depth": 0.011, "units": "meters", "confidence": 0.8}, "transform": {"position": [-0.088, 0.018, 0], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.8}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "barrel-muzzle", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "muzzle-crown", "detailRef": "muzzle-crown", "description": "Barrel muzzle face in slide nose", "kind": "identity-block", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "structural-pass", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_barrel_muzzle_13.add(mesh_barrel_muzzle_13);
  meshes["barrel-muzzle"] = mesh_barrel_muzzle_13;
  colliders["barrel-muzzle"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["barrel-muzzle"] ??= [];
  destructionGroups["barrel-muzzle"].push(node_barrel_muzzle_13);

  const attachment_mag_release_14 = {"parentId": "root", "parentSocket": "mag-release-bore", "localStart": [0.028, -0.014, 0.011], "localEnd": [0.028, -0.014, 0.0155], "contactNormal": [0, 0, 1], "contactType": "socket-insert", "embedDepth": 0.004, "overlap": 0.004, "gapTolerance": 0.0005, "baseRadius": 0.0045, "endRadius": 0.0042};
  const endpoint_mag_release_14 = makeAttachmentEndpoint(attachment_mag_release_14);
  const node_mag_release_14 = new THREE.Group();
  node_mag_release_14.name = "Magazine release button__pivot";
  if (endpoint_mag_release_14) {
    node_mag_release_14.position.copy(endpoint_mag_release_14.start);
    node_mag_release_14.rotation.set(0, 0, 0);
    node_mag_release_14.scale.set(1, 1, 1);
  } else {
    node_mag_release_14.position.set(0.028, -0.014, 0.011);
    node_mag_release_14.rotation.set(0.0, 0.0, 0.0);
    node_mag_release_14.scale.set(0.009, 0.01, 0.009);
  }
  node_mag_release_14.userData.sculptComponent = {"id": "mag-release", "name": "Magazine release button", "level": "micro", "role": "control", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "Cylindrical machined member modeled as an endpoint strut between anchor points.", "geometryDescriptor": {"topologyIntent": "cylinder for Magazine release button", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "mag-release-bore", "localStart": [0.028, -0.014, 0.011], "localEnd": [0.028, -0.014, 0.0155], "contactNormal": [0, 0, 1], "contactType": "socket-insert", "embedDepth": 0.004, "overlap": 0.004, "gapTolerance": 0.0005, "baseRadius": 0.0045, "endRadius": 0.0042}, "dimensions": {"width": 0.009, "height": 0.01, "depth": 0.009, "units": "meters", "confidence": 0.7}, "transform": {"position": [0.028, -0.014, 0.011], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.7}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "mag-release", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "mag-release-button", "detailRef": "mag-release-button", "description": "Round button aft of trigger guard", "kind": "identity-block", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "form-refinement", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_mag_release_14.userData.actionProfile = {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.7}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "mag-release", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}};
  (nodes["root"] ?? root).add(node_mag_release_14);
  nodes["mag-release"] = node_mag_release_14;
  const mesh_mag_release_14Geometry = endpoint_mag_release_14
    ? new THREE.CylinderGeometry(endpoint_mag_release_14.endRadius, endpoint_mag_release_14.baseRadius, endpoint_mag_release_14.length, 32, 12)
    : new THREE.CylinderGeometry(0.5, 0.5, 1, 48, 16);
  const mesh_mag_release_14 = new THREE.Mesh(
    mesh_mag_release_14Geometry,
    materialMap["blued-steel"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 })
  );
  mesh_mag_release_14.name = "Magazine release button";
  if (endpoint_mag_release_14) {
    mesh_mag_release_14.position.copy(endpoint_mag_release_14.midpoint);
    mesh_mag_release_14.quaternion.copy(endpoint_mag_release_14.quaternion);
  }
  mesh_mag_release_14.castShadow = options.castShadow ?? true;
  mesh_mag_release_14.receiveShadow = options.receiveShadow ?? true;
  mesh_mag_release_14.userData.sculptComponent = {"id": "mag-release", "name": "Magazine release button", "level": "micro", "role": "control", "importance": 0.6, "confidence": 0.7, "primitive": "cylinder", "topologyClass": "assembled-solid", "topologyRationale": "Cylindrical machined member modeled as an endpoint strut between anchor points.", "geometryDescriptor": {"topologyIntent": "cylinder for Magazine release button", "edgeTreatment": {"type": "bevel", "bevelRadius": 0.0012, "segments": 2}, "deformationStack": [], "uvStrategy": "generated procedural coordinates", "normalStrategy": "vertex normals from generated geometry"}, "parent": "root", "attachment": {"parentId": "root", "parentSocket": "mag-release-bore", "localStart": [0.028, -0.014, 0.011], "localEnd": [0.028, -0.014, 0.0155], "contactNormal": [0, 0, 1], "contactType": "socket-insert", "embedDepth": 0.004, "overlap": 0.004, "gapTolerance": 0.0005, "baseRadius": 0.0045, "endRadius": 0.0042}, "dimensions": {"width": 0.009, "height": 0.01, "depth": 0.009, "units": "meters", "confidence": 0.7}, "transform": {"position": [0.028, -0.014, 0.011], "rotation": [0, 0, 0]}, "actionProfile": {"animationRole": "static", "pivot": {"mode": "explicit", "localPosition": [0, 0, 0], "axis": [0, 0, 1], "confidence": 0.7}, "transformChannels": {"translate": true, "rotate": true, "scale": true, "bend": false, "twist": false, "detach": false, "visibility": true, "materialState": true}, "sockets": [], "collider": {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."}, "constraints": [], "destruction": {"breakable": false, "fractureGroup": "mag-release", "seamRefs": [], "detachableFragments": [], "breakImpulse": 0.0, "debrisMaterial": "base"}}, "material": "blued-steel", "materialLayers": ["blued-steel"], "deformations": [], "joints": [], "seams": [], "localFeatures": [{"id": "mag-release-button", "detailRef": "mag-release-button", "description": "Round button aft of trigger guard", "kind": "identity-block", "evidenceRefs": ["full-object"]}], "surfaceDetail": {"macroRoughness": 0.42, "microRoughness": 0.12, "bumpAmplitude": 0.0004, "normalPattern": "fine-abrasion", "displacementPattern": "", "occlusionPattern": "cavity-darkening", "edgeWearPattern": "bright-holster-wear-on-bevels", "notes": "worn satin blued steel per reference"}, "evidenceRefs": ["full-object"], "details": [], "fidelityTier": "form-refinement", "colorMaterialRecipe": {"dominantAlbedo": "rgba(30, 32, 36, 1.0)", "secondaryAlbedo": "rgba(72, 76, 84, 1.0)", "materialClass": "metal", "materialClassConfidence": 0.85, "colorGradient": {"type": "linear", "stops": [{"pos": 0.0, "color": "rgba(30, 32, 36, 1.0)"}, {"pos": 1.0, "color": "rgba(72, 76, 84, 1.0)"}]}}};
  node_mag_release_14.add(mesh_mag_release_14);
  meshes["mag-release"] = mesh_mag_release_14;
  colliders["mag-release"] = {"type": "box", "offset": [0, 0, 0], "scale": [1, 1, 1], "isTrigger": false, "notes": "Replace with sphere/capsule/compound proxy when the object shape demands it."};
  destructionGroups["mag-release"] ??= [];
  destructionGroups["mag-release"].push(node_mag_release_14);

  // repetition system: slide-serrations (InstancedMesh, radial, count=9, level=micro)
  {
    const parent = nodes["slide"] ?? root;
    const geo = new THREE.BoxGeometry(1, 1, 1, 12, 12, 12);
    const mat = materialMap["blued-steel"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 });
    const scl = [0.1, 0.1, 0.1];
    const axis = new THREE.Vector3(0.0, 0.0, 1.0).normalize();
    const radius = 0.0;
    const seed = Math.abs(axis.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
    const perp = new THREE.Vector3().crossVectors(axis, seed).normalize();
    // One InstancedMesh = one draw call for all repeated parts (teeth/fasteners/spokes),
    // replacing the former per-instance Mesh clone loop (real-time perf principle).
    const cluster = new THREE.InstancedMesh(geo, mat, 9);
    const _m = new THREE.Matrix4();
    const _p = new THREE.Vector3();
    const _q = new THREE.Quaternion();
    const _s = new THREE.Vector3(scl[0], scl[1], scl[2]);
    for (let i = 0; i < 9; i++) {
      const ang = ((0.0) + (i * 360) / 9) * Math.PI / 180;
      const dir = perp.clone().applyQuaternion(new THREE.Quaternion().setFromAxisAngle(axis, ang));
      _p.copy(radius > 0 ? dir.clone().multiplyScalar(radius * 0.5) : new THREE.Vector3());
      _q.setFromUnitVectors(new THREE.Vector3(1, 0, 0), dir);
      _m.compose(_p, _q, _s);
      cluster.setMatrixAt(i, _m);
    }
    cluster.instanceMatrix.needsUpdate = true;
    cluster.castShadow = options.castShadow ?? true;
    cluster.receiveShadow = options.receiveShadow ?? true;
    cluster.name = "slide-serrations";
    parent.add(cluster);
  }

  // repetition system: grip-screws-left (InstancedMesh, radial, count=1, level=micro)
  {
    const parent = nodes["grip-panel-left"] ?? root;
    const geo = new THREE.SphereGeometry(0.5, 64, 40);
    const mat = materialMap["bright-steel"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 });
    const scl = [0.14, 0.081, 2.0];
    const axis = new THREE.Vector3(0.0, 0.0, 1.0).normalize();
    const radius = 0.5;
    const seed = Math.abs(axis.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
    const perp = new THREE.Vector3().crossVectors(axis, seed).normalize();
    // One InstancedMesh = one draw call for all repeated parts (teeth/fasteners/spokes),
    // replacing the former per-instance Mesh clone loop (real-time perf principle).
    const cluster = new THREE.InstancedMesh(geo, mat, 1);
    const _m = new THREE.Matrix4();
    const _p = new THREE.Vector3();
    const _q = new THREE.Quaternion();
    const _s = new THREE.Vector3(scl[0], scl[1], scl[2]);
    for (let i = 0; i < 1; i++) {
      const ang = ((0.0) + (i * 360) / 1) * Math.PI / 180;
      const dir = perp.clone().applyQuaternion(new THREE.Quaternion().setFromAxisAngle(axis, ang));
      _p.copy(radius > 0 ? dir.clone().multiplyScalar(radius * 0.5) : new THREE.Vector3());
      _q.setFromUnitVectors(new THREE.Vector3(1, 0, 0), dir);
      _m.compose(_p, _q, _s);
      cluster.setMatrixAt(i, _m);
    }
    cluster.instanceMatrix.needsUpdate = true;
    cluster.castShadow = options.castShadow ?? true;
    cluster.receiveShadow = options.receiveShadow ?? true;
    cluster.name = "grip-screws-left";
    parent.add(cluster);
  }

  // repetition system: grip-screws-right (InstancedMesh, radial, count=1, level=micro)
  {
    const parent = nodes["grip-panel-right"] ?? root;
    const geo = new THREE.SphereGeometry(0.5, 64, 40);
    const mat = materialMap["bright-steel"] ?? new THREE.MeshStandardMaterial({ color: 0x888888 });
    const scl = [0.14, 0.081, 2.0];
    const axis = new THREE.Vector3(0.0, 0.0, 1.0).normalize();
    const radius = 0.5;
    const seed = Math.abs(axis.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
    const perp = new THREE.Vector3().crossVectors(axis, seed).normalize();
    // One InstancedMesh = one draw call for all repeated parts (teeth/fasteners/spokes),
    // replacing the former per-instance Mesh clone loop (real-time perf principle).
    const cluster = new THREE.InstancedMesh(geo, mat, 1);
    const _m = new THREE.Matrix4();
    const _p = new THREE.Vector3();
    const _q = new THREE.Quaternion();
    const _s = new THREE.Vector3(scl[0], scl[1], scl[2]);
    for (let i = 0; i < 1; i++) {
      const ang = ((0.0) + (i * 360) / 1) * Math.PI / 180;
      const dir = perp.clone().applyQuaternion(new THREE.Quaternion().setFromAxisAngle(axis, ang));
      _p.copy(radius > 0 ? dir.clone().multiplyScalar(radius * 0.5) : new THREE.Vector3());
      _q.setFromUnitVectors(new THREE.Vector3(1, 0, 0), dir);
      _m.compose(_p, _q, _s);
      cluster.setMatrixAt(i, _m);
    }
    cluster.instanceMatrix.needsUpdate = true;
    cluster.castShadow = options.castShadow ?? true;
    cluster.receiveShadow = options.receiveShadow ?? true;
    cluster.name = "grip-screws-right";
    parent.add(cluster);
  }

  root.userData.sculptRuntime = { nodes, meshes, sockets, colliders, destructionGroups } satisfies ProceduralModelRuntime;
  root.userData.lookDevTargets = {"qualityPriority": "reference-fidelity", "materialPass": {"albedoPaletteRequired": true, "roughnessVariationRequired": true, "normalOrBumpRequired": true, "localOverridesRequired": true, "minimumTextureResolution": 1024, "preferredTextureResolution": 2048, "independentMapChannels": ["albedo", "roughness", "height", "normal", "ambient-occlusion"], "requiredSurfaceFrequencyBands": ["macro", "meso", "micro"], "geometryReliefRequiredWhenSilhouetteAffected": true, "referencePbrExtraction": {"requiredWhenSourceImagePresent": true, "targetThreshold": 0.7, "stopOnLowConfidence": true, "script": "forge/stage1_intake/extract_pbr_evidence.py", "acceptedLimitation": "single-image extraction is reference-derived inference, not exact photogrammetry"}, "mustAvoid": ["single flat albedo per material", "uniform roughness", "albedo texture reused as roughness/height/normal/AO", "single-frequency random noise", "plastic-looking smooth bark, stone, cloth, foliage, or aged material", "local color/detail described only in prose without material masks", "claiming exact PBR recovery when confidence is below the target threshold"]}, "lightingPass": {"requiredTerms": ["key light", "fill light", "rim or environment light", "exposure", "tone mapping", "background", "contact shadow"], "mustAvoid": ["ambient-only lighting", "flat value range", "missing contact shadow", "reference lighting copied without separating material readability"]}, "screenshotReview": ["Compare albedo palette and local color zones.", "Compare roughness/normal/bump response under light.", "Compare cavity dirt, edge wear, stains, moss, scratches, or other local masks.", "Compare key/fill/rim structure, exposure, tone mapping, background, and contact shadows.", "Capture a neutral-light render to verify material readability without reference lighting.", "Capture a grazing-light close-up to expose flat normals, uniform roughness, tiling, and plastic highlights.", "Capture a reference-matched render from the same camera framing as the source."]};
  root.userData.actionReadiness = {
    note: 'Use root.userData.sculptRuntime.nodes for transforms, sockets for attachments, colliders for physics proxies, and destructionGroups for breakable sets.',
  };
  return root;
}

export function createHiPowerHandgunLookDevLights(
  mode: 'neutral' | 'grazing' | 'reference' = 'neutral',
): THREE.Group {
  const lights = new THREE.Group();
  lights.name = "Hi-Power Handgun look-dev lights";
  const hemi = new THREE.HemisphereLight(
    mode === 'reference' ? 0xfff0d6 : 0xf2f4ff,
    0x363b42,
    mode === 'grazing' ? 0.28 : mode === 'reference' ? 0.72 : 0.85,
  );
  lights.add(hemi);
  const key = new THREE.DirectionalLight(
    mode === 'reference' ? 0xffcf8a : 0xfff4e8,
    mode === 'grazing' ? 4.2 : mode === 'reference' ? 2.6 : 2.15,
  );
  if (mode === 'grazing') key.position.set(7.5, 1.1, 4.0);
  else if (mode === 'reference') key.position.set(-4.5, 7.5, 5.0);
  else key.position.set(-4.0, 6.0, 5.5);
  key.castShadow = true;
  key.shadow.mapSize.set(4096, 4096);
  key.shadow.bias = -0.00025;
  key.shadow.normalBias = 0.018;
  key.shadow.radius = 7;
  key.shadow.blurSamples = 24;
  key.shadow.camera.near = 0.5;
  key.shadow.camera.far = 30;
  key.shadow.camera.left = -2.6;
  key.shadow.camera.right = 2.6;
  key.shadow.camera.top = 2.6;
  key.shadow.camera.bottom = -2.6;
  key.shadow.camera.updateProjectionMatrix();
  lights.add(key);
  const fill = new THREE.DirectionalLight(0xa8c4ff, mode === 'grazing' ? 0.12 : 0.42);
  fill.position.set(4.0, 3.0, 3.5);
  lights.add(fill);
  const rim = new THREE.DirectionalLight(0xfff1c4, mode === 'grazing' ? 0.28 : 0.85);
  rim.position.set(0.5, 4.5, -6.0);
  lights.add(rim);
  lights.userData.reviewMode = mode;
  lights.userData.lightingFromPhoto = [{"id": "key", "type": "directional", "position": [-0.3, 0.8, 0.6], "intensity": 2.6, "color": "#ffffff", "note": "Soft studio key from upper front-left; broad even highlights on slide flat"}, {"id": "fill", "type": "directional", "position": [0.5, 0.2, 0.8], "intensity": 0.9, "color": "#f4f6ff", "note": "Soft fill from camera side; shadow side only slightly darker"}, {"id": "rim", "type": "directional", "position": [0.2, 0.6, -0.8], "intensity": 0.7, "color": "#ffffff", "note": "Mild top-rear rim separating slide top from background"}, {"id": "env", "type": "hemisphere", "skyColor": "#ffffff", "groundColor": "#b8b8b8", "intensity": 0.5, "note": "White seamless background bounce"}, {"id": "exposure-tonemap", "type": "render-settings", "exposure": 1.0, "toneMapping": "ACES filmic", "note": "exposure 1.0 with ACES filmic tone mapping; reference is evenly exposed studio shot with no clipped highlights on steel"}, {"id": "contact-shadow", "type": "shadow-behavior", "note": "soft contact shadow / ground shadow directly under frame rail line and grip butt as in reference; ambient occlusion in serration and checkering cavities"}];
  lights.userData.lookDevTargets = {"qualityPriority": "reference-fidelity", "materialPass": {"albedoPaletteRequired": true, "roughnessVariationRequired": true, "normalOrBumpRequired": true, "localOverridesRequired": true, "minimumTextureResolution": 1024, "preferredTextureResolution": 2048, "independentMapChannels": ["albedo", "roughness", "height", "normal", "ambient-occlusion"], "requiredSurfaceFrequencyBands": ["macro", "meso", "micro"], "geometryReliefRequiredWhenSilhouetteAffected": true, "referencePbrExtraction": {"requiredWhenSourceImagePresent": true, "targetThreshold": 0.7, "stopOnLowConfidence": true, "script": "forge/stage1_intake/extract_pbr_evidence.py", "acceptedLimitation": "single-image extraction is reference-derived inference, not exact photogrammetry"}, "mustAvoid": ["single flat albedo per material", "uniform roughness", "albedo texture reused as roughness/height/normal/AO", "single-frequency random noise", "plastic-looking smooth bark, stone, cloth, foliage, or aged material", "local color/detail described only in prose without material masks", "claiming exact PBR recovery when confidence is below the target threshold"]}, "lightingPass": {"requiredTerms": ["key light", "fill light", "rim or environment light", "exposure", "tone mapping", "background", "contact shadow"], "mustAvoid": ["ambient-only lighting", "flat value range", "missing contact shadow", "reference lighting copied without separating material readability"]}, "screenshotReview": ["Compare albedo palette and local color zones.", "Compare roughness/normal/bump response under light.", "Compare cavity dirt, edge wear, stains, moss, scratches, or other local masks.", "Compare key/fill/rim structure, exposure, tone mapping, background, and contact shadows.", "Capture a neutral-light render to verify material readability without reference lighting.", "Capture a grazing-light close-up to expose flat normals, uniform roughness, tiling, and plastic highlights.", "Capture a reference-matched render from the same camera framing as the source."]};
  return lights;
}

// PBR materials (clearcoat/iridescence/transmission/anisotropy) need an environment
// map to visually behave as intended — call this once per renderer and assign the
// result to scene.environment before rendering. No external HDR asset required.
export function createHiPowerHandgunEnvironment(renderer: THREE.WebGLRenderer): THREE.Texture {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const texture = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  pmrem.dispose();
  return texture;
}

// Plan 1.3 §3.2 — auto-framing by bounding box. The Divine Eye can only compare a
// render to the reference if the object is FRAMED consistently (an object framed
// differently scores as wrong even when its shape is right). This positions the camera
// deterministically from the object's bounding box so it fills the frame at a stable
// margin, and sets near/far to the object scale. Call after adding the model to the
// scene, and again on resize (after updating camera.aspect).
export function frameHiPowerHandgunCamera(
  camera: THREE.PerspectiveCamera,
  object: THREE.Object3D,
  options: { margin?: number; azimuthDeg?: number; elevationDeg?: number } = {},
): void {
  const box = new THREE.Box3().setFromObject(object);
  if (box.isEmpty()) return;
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const margin = options.margin ?? 1.15;
  const maxDim = Math.max(size.x, size.y, size.z) * margin;
  const fov = (camera.fov * Math.PI) / 180;
  // distance so the largest object dimension fits vertically in the frame
  const distance = (maxDim / 2) / Math.tan(fov / 2);
  const az = ((options.azimuthDeg ?? 0) * Math.PI) / 180;
  const el = ((options.elevationDeg ?? 0) * Math.PI) / 180;
  const dir = new THREE.Vector3(
    Math.sin(az) * Math.cos(el),
    Math.sin(el),
    Math.cos(az) * Math.cos(el),
  );
  camera.position.copy(center).addScaledVector(dir, distance);
  camera.near = Math.max(0.01, distance - maxDim);
  camera.far = distance + maxDim * 2;
  camera.lookAt(center);
  camera.updateProjectionMatrix();
}

// Plan 1.3 §3.2c — PRESENTATION composer (DOF + bloom). CRITICAL (R-POSTFX): this is
// for the showcase/hero render ONLY. The Divine Eye's EVALUATION render MUST use a
// plain renderer with NO composer — bloom blows highlights and DOF blurs edges, which
// would corrupt the deterministic IoU/DCD/edge/blowout signals. Enable dof/bloom ONLY
// when the reference photo actually exhibits them (detect_reference_effects.py authorizes).
export function createHiPowerHandgunPresentationComposer(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  options: { dof?: boolean; bloom?: boolean; bloomStrength?: number; dofFocus?: number; dofAperture?: number } = {},
): EffectComposer {
  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  if (options.dof) {
    composer.addPass(new BokehPass(scene, camera, {
      focus: options.dofFocus ?? 10.0,
      aperture: options.dofAperture ?? 0.0002,
      maxblur: 0.01,
    }));
  }
  if (options.bloom) {
    const size = new THREE.Vector2();
    renderer.getSize(size);
    composer.addPass(new UnrealBloomPass(size, options.bloomStrength ?? 0.4, 0.4, 0.85));
  }
  return composer;
}

export function configureHiPowerHandgunRenderer(renderer: THREE.WebGLRenderer): void {
  // Load-bearing for view-dependent finishes (anodized / Doppler): without ACES + sRGB
  // the environment reflection reads flat/washed instead of a believable metal response.
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
}

export function createHiPowerHandgunInspectControls(
  camera: THREE.Camera,
  domElement: HTMLElement,
): OrbitControls {
  // View-dependent finishes only read correctly once the user orbits — their color
  // comes from the environment reflection, not albedo, so free rotation matters here.
  const controls = new OrbitControls(camera, domElement);
  controls.enableDamping = true;
  controls.minDistance = 1.0;
  controls.maxDistance = 8.0;
  controls.autoRotate = false;
  return controls;
}
