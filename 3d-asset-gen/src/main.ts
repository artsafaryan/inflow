import * as THREE from "three";
import { GLTFExporter } from "three/examples/jsm/exporters/GLTFExporter.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { createHiPowerHandgunModel } from "./createHiPowerHandgunModel";

// Render harness for the img2threejs review loop.
// Query params:
//   view = side | orbit1 | orbit2   (side matches the reference camera: gun's left side, muzzle to image-left)
//   w, h = canvas size (default 888x592 to match the reference PNG)
declare global {
  interface Window {
    __ready: boolean;
    exportGLB: () => Promise<string>;
    renderView: (view: string) => void;
  }
}

const params = new URLSearchParams(location.search);
const W = Number(params.get("w") ?? 888);
const H = Number(params.get("h") ?? 592);
const view = params.get("view") ?? "side";

const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setSize(W, H);
renderer.setPixelRatio(1);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0xffffff);
// Neutral studio environment: dark blued metal has no diffuse term, so without an
// env map (metalness 0.9) it renders pure black instead of the reference's satin sheen.
if (params.get("env") !== "0") {
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.35;
}

const model = createHiPowerHandgunModel({ castShadow: true, receiveShadow: true });
scene.add(model);

// Lighting per spec.lightingFromPhoto: soft studio key/fill/rim + white bounce.
// From the lighting pass onward the generated factory embeds its own light rig from the
// same spec — stacking both rigs doubles exposure and blows out the slide flats, so the
// viewer only adds its rig when the model has no lights of its own.
let modelHasLights = false;
model.traverse((o) => {
  if ((o as THREE.Light).isLight) modelHasLights = true;
});
if (!modelHasLights) {
  const key = new THREE.DirectionalLight(0xffffff, 2.6);
  key.position.set(-0.3, 0.8, 0.6);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  scene.add(key);
  const fill = new THREE.DirectionalLight(0xf4f6ff, 0.9);
  fill.position.set(0.5, 0.2, 0.8);
  scene.add(fill);
  const rim = new THREE.DirectionalLight(0xffffff, 0.7);
  rim.position.set(0.2, 0.6, -0.8);
  scene.add(rim);
  const hemi = new THREE.HemisphereLight(0xffffff, 0xb8b8b8, 0.5);
  scene.add(hemi);
}

// Soft contact shadow: white ground just below the model catching shadows only.
const box = new THREE.Box3().setFromObject(model);
const size = box.getSize(new THREE.Vector3());
// Shadow off by default: the review gates threshold the render into a foreground
// mask and a soft ground shadow inflates the silhouette bbox. ?shadow=1 for beauty shots.
const shadowOpacity = params.get("shadow") === "1" ? 0.12 : 0.0;
const ground = new THREE.Mesh(
  new THREE.PlaneGeometry(2, 2),
  new THREE.ShadowMaterial({ opacity: shadowOpacity })
);
ground.rotation.x = -Math.PI / 2;
ground.position.y = box.min.y - 0.004;
ground.receiveShadow = true;
scene.add(ground);

// Camera: long-lens near-orthographic side view matching the reference framing
// (foreground spans ~88% of image width).
const fov = 18;
const camera = new THREE.PerspectiveCamera(fov, W / H, 0.01, 10);

// Framing is frozen to the reference-derived subject box (not the live model bounds)
// so it stays identical across build passes: the reference photo's subject spans
// x 51..839 px (88.74% of width) and y 44..558 px (86.82% of height) of an 888x592
// frame, which maps to this world box at 0.254 mm/px.
const SUBJECT = {
  cx: -0.0005, cy: -0.02895,       // world center of the reference subject box
  width: 0.2,                       // world width of the subject box
  widthFrac: 0.8874,                // fraction of image width it must fill
  screenOffX: 0.0011, screenOffY: -0.0119, // empirically calibrated against the reference framing
};

function placeCamera(v: string) {
  const visW = SUBJECT.width / SUBJECT.widthFrac;
  const visH = visW / (W / H);
  const dist = visH / (2 * Math.tan((fov * Math.PI) / 360));
  const center = new THREE.Vector3(
    SUBJECT.cx - SUBJECT.screenOffX * visW,
    SUBJECT.cy + SUBJECT.screenOffY * visH,
    0
  );
  let az = 0; // radians around +Y, 0 = camera at +Z (gun's left side)
  let el = 0;
  if (v === "orbit1") { az = Math.PI / 5; el = Math.PI / 12; }
  if (v === "orbit2") { az = -Math.PI / 4.5; el = -Math.PI / 24; }
  camera.position.set(
    center.x + dist * Math.sin(az) * Math.cos(el),
    center.y + dist * Math.sin(el),
    center.z + dist * Math.cos(az) * Math.cos(el)
  );
  camera.lookAt(center);
  camera.updateProjectionMatrix();
}

function render() {
  renderer.render(scene, camera);
}

window.renderView = (v: string) => {
  placeCamera(v);
  render();
};

window.exportGLB = () =>
  new Promise<string>((resolve, reject) => {
    // The factory stores the full sculpt spec in every node's userData; exported as
    // glTF extras that ballooned the JSON chunk to ~39 MB. Swap in minimal identity
    // extras for the export and restore afterwards.
    const stash = new Map<THREE.Object3D, Record<string, unknown>>();
    model.traverse((o) => {
      stash.set(o, o.userData);
      o.userData = {
        sculptComponentId: (o.userData?.sculptComponent as { id?: string } | undefined)?.id,
        animationRole: (o.userData?.actionProfile as { animationRole?: string } | undefined)?.animationRole,
      };
    });
    const restore = () => stash.forEach((ud, o) => { o.userData = ud; });
    const exporter = new GLTFExporter();
    exporter.parse(
      model,
      (result) => {
        const buf = result as ArrayBuffer;
        let binary = "";
        const bytes = new Uint8Array(buf);
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
        }
        restore();
        resolve(btoa(binary));
      },
      (err) => { restore(); reject(err); },
      // 512px cap keeps the embedded noise/knurl textures at prop-appropriate size
      // (uncapped 1024px canvases ballooned the GLB to ~41 MB).
      { binary: true, maxTextureSize: 512 }
    );
  });

placeCamera(view);
render();
(window as unknown as Record<string, unknown>).__scene = scene;
(window as unknown as Record<string, unknown>).__model = model;
window.__ready = true;
