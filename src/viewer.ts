import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { Body } from './types';

export function createViewer(container: HTMLElement) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.1;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 5000);
  camera.up.set(0, 0, 1);
  camera.position.set(-80, -260, 200);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.listenToKeyEvents(container); // container has tabindex: arrows pan, Shift/Ctrl + arrows orbit
  controls.enableDamping = true;
  controls.maxPolarAngle = Math.PI / 2 - 0.03;

  const hemi = new THREE.HemisphereLight(0xfbf8f1, 0x6f695e, 1.5);
  hemi.position.set(0, 0, 1);
  // Key light from the north-west, the cartographic hillshade convention.
  const key = new THREE.DirectionalLight(0xfff3e2, 2.6);
  key.castShadow = true;
  key.shadow.mapSize.set(4096, 4096);
  key.shadow.radius = 3;
  key.shadow.bias = -0.0003;
  key.shadow.normalBias = 0.2;
  const fill = new THREE.DirectionalLight(0xdce6ff, 0.45);
  scene.add(hemi, key, key.target, fill, fill.target);

  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.ShadowMaterial({ color: 0x2b2620, opacity: 0.22 }),
  );
  ground.receiveShadow = true;
  scene.add(ground);

  const model = new THREE.Group();
  const ref = new THREE.Group(); // real-size reference object, next to the model's front-right corner
  const bed = new THREE.Group(); // printer bed outline under the model
  scene.add(model, ref, bed);
  let framedFor = '';

  function place(refit: boolean) {
    const mbox = new THREE.Box3().setFromObject(model);
    ref.visible = bed.visible = !mbox.isEmpty();
    if (mbox.isEmpty()) return;
    const mc = mbox.getCenter(new THREE.Vector3());
    bed.position.set(mc.x + bedOffsetX, mc.y, mbox.min.z - 0.3);
    ref.position.set(0, 0, 0);
    const rb = new THREE.Box3().setFromObject(ref);
    if (!rb.isEmpty()) ref.position.set(mbox.max.x + 10 - rb.min.x, mbox.min.y - rb.min.y, mbox.min.z - rb.min.z);
    // Lights, shadows and framing cover the reference too; the footprint key below is the model's alone.
    const box = mbox.clone().union(new THREE.Box3().setFromObject(ref));
    const c = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const r = size.length() / 2;

    ground.scale.set(r * 10, r * 10, 1);
    ground.position.set(c.x, c.y, box.min.z - 0.02);
    key.target.position.copy(c);
    key.position.copy(c).addScaledVector(new THREE.Vector3(-0.55, 0.45, 0.75).normalize(), r * 3);
    fill.target.position.copy(c);
    fill.position.copy(c).addScaledVector(new THREE.Vector3(0.7, -0.3, 0.4).normalize(), r * 3);
    const s = key.shadow.camera;
    s.left = s.bottom = -r * 1.3;
    s.right = s.top = r * 1.3;
    s.near = r * 0.5;
    s.far = r * 6;
    s.updateProjectionMatrix();

    // Only re-frame the camera when the footprint changes, so tweaking params keeps the view.
    const msize = mbox.getSize(new THREE.Vector3());
    const footprint = `${msize.x.toFixed(0)}x${msize.y.toFixed(0)}`;
    if (!refit && footprint === framedFor) return;
    framedFor = footprint;
    fit(); // the stage may have just been resized; frame for its real aspect
    // Fit the bounding sphere inside the narrower of the vertical and horizontal FOVs (portrait screens).
    const vHalf = THREE.MathUtils.degToRad(camera.fov / 2);
    const half = Math.min(vHalf, Math.atan(Math.tan(vHalf) * camera.aspect));
    const dist = (r / Math.sin(half)) * 1.02;
    camera.near = r / 50;
    camera.far = r * 40;
    camera.position.copy(c).addScaledVector(new THREE.Vector3(-0.3, -1, 0.95).normalize(), dist);
    camera.updateProjectionMatrix();
    controls.target.copy(c);
    controls.minDistance = r * 0.25;
    controls.maxDistance = r * 6;
    controls.update();
  }

  function show(bodies: Body[]) {
    for (const m of model.children as THREE.Mesh[]) {
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
    model.clear();
    if (!bodies.length) framedFor = ''; // cleared for a new track: frame the next model afresh
    for (const b of bodies) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(b.positions, 3));
      geo.setIndex(new THREE.BufferAttribute(b.indices, 1));
      geo.computeVertexNormals();
      const mesh = new THREE.Mesh(
        geo,
        new THREE.MeshStandardMaterial({ color: b.color, roughness: 0.85, metalness: 0 }),
      );
      mesh.name = b.name;
      mesh.castShadow = mesh.receiveShadow = true;
      model.add(mesh);
    }
    place(false);
  }

  function setColor(name: string, color: string) {
    const m = model.getObjectByName(name) as THREE.Mesh | undefined;
    (m?.material as THREE.MeshStandardMaterial | undefined)?.color.set(color);
  }

  function clearGroup(g: THREE.Group) {
    g.traverse((o) => {
      if (o instanceof THREE.Mesh || o instanceof THREE.Line) {
        o.geometry.dispose();
        (o.material as THREE.Material).dispose();
      }
    });
    g.clear();
  }

  /** Show a real-size object beside the model ('none' to hide). Reframes so it is in view. */
  function setReference(kind: string) {
    clearGroup(ref);
    for (const m of buildReference(kind)) {
      m.castShadow = m.receiveShadow = true;
      ref.add(m);
    }
    place(true);
  }

  /** Print bed outline [w, h] in mm under the model, its centre offsetX mm from the model's (as exported);
   *  accent-tinted when the model doesn't fit. */
  let bedOffsetX = 0;
  function setBed(size: [number, number] | null, fits: boolean, offsetX = 0) {
    clearGroup(bed);
    bedOffsetX = offsetX;
    if (!size) return;
    const [w, h] = size;
    const plate = new THREE.Mesh(
      new THREE.PlaneGeometry(w, h),
      new THREE.MeshBasicMaterial({ color: 0x1f2328, transparent: true, opacity: 0.06, depthWrite: false }),
    );
    const pts = [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]].map(([x, y]) => new THREE.Vector3(x, y, 0.05));
    const edge = new THREE.LineLoop(
      new THREE.BufferGeometry().setFromPoints(pts),
      new THREE.LineBasicMaterial({ color: fits ? 0x565a5f : 0xd63c24 }),
    );
    bed.add(plate, edge);
    place(false);
  }

  // Graphic scale bar: an element whose CSS width is `mm` of model at the orbit target's distance.
  let bar: { el: HTMLElement; mm: number } | null = null;
  const setScaleBar = (el: HTMLElement | null, mm: number) => (bar = el ? { el, mm } : null);

  function fit() {
    const { clientWidth: w, clientHeight: h } = container;
    if (!w || !h) return;
    renderer.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  new ResizeObserver(fit).observe(container);

  renderer.setAnimationLoop(() => {
    controls.update();
    if (bar) {
      // ponytail: screen-space approximation, exact only at the orbit target's depth.
      const d = camera.position.distanceTo(controls.target);
      const px = (bar.mm * container.clientHeight) / (2 * d * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));
      const w = `${Math.round(px)}px`;
      if (bar.el.style.width !== w) bar.el.style.width = w;
    }
    renderer.render(scene, camera);
  });

  /**
   * Boundary drawing, top-down: click to add a point (on the terrain, else on the plane z = planeZ), click the first
   * point, double-click or press Enter to close, Backspace to undo, Esc to cancel. done gets the points in model mm,
   * or null. Returns a cancel function.
   */
  function draw(planeZ: number, done: (pts: [number, number][] | null) => void): () => void {
    const el = renderer.domElement;
    const mbox = new THREE.Box3().setFromObject(model);
    const c = mbox.getCenter(new THREE.Vector3()), r = mbox.getSize(new THREE.Vector3()).length() / 2;
    const half = Math.min(THREE.MathUtils.degToRad(camera.fov / 2), Math.atan(Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * camera.aspect));
    const dist = (r / Math.sin(half)) * 1.02;
    camera.position.set(c.x, c.y - dist * 1e-3, c.z + dist); // straight down, north up
    controls.target.copy(c);
    controls.enableRotate = false;
    controls.update();

    const pts: [number, number, number][] = []; // picked x, y, z: drawn where clicked, so no parallax
    const geo = new THREE.BufferGeometry();
    const mat = { color: 0xd63c24, depthTest: false, transparent: true };
    const line = new THREE.Line(geo, new THREE.LineBasicMaterial(mat));
    const dots = new THREE.Points(geo, new THREE.PointsMaterial({ ...mat, size: 7, sizeAttenuation: false }));
    line.renderOrder = dots.renderOrder = 999;
    scene.add(line, dots);
    const redraw = (cursor?: [number, number, number]) => {
      const line = [...pts, ...(cursor ? [cursor] : [])].flat();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(line, 3)); // setFromPoints can't grow a buffer
      geo.computeBoundingSphere();
    };

    const ray = new THREE.Raycaster(), ndc = new THREE.Vector2(), plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), -planeZ);
    /** terrain: raycast the model (slow on a big mesh, so clicks only), else the plane. */
    const pick = (ev: PointerEvent, terrain: boolean): [number, number, number] | null => {
      const rect = el.getBoundingClientRect();
      ndc.set(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1);
      ray.setFromCamera(ndc, camera);
      const hit = (terrain && ray.intersectObjects(model.children, false)[0]?.point) || ray.ray.intersectPlane(plane, new THREE.Vector3());
      return hit ? [hit.x, hit.y, hit.z] : null;
    };
    const screenPx = ([x, y, z]: [number, number, number]) => {
      const v = new THREE.Vector3(x, y, z).project(camera);
      return [((v.x + 1) / 2) * el.clientWidth, ((1 - v.y) / 2) * el.clientHeight];
    };
    const near = (a: [number, number, number], ev: PointerEvent, px: number) => {
      const [sx, sy] = screenPx(a), rect = el.getBoundingClientRect();
      return Math.hypot(sx - (ev.clientX - rect.left), sy - (ev.clientY - rect.top)) < px;
    };
    const area = () => pts.reduce((s, [x, y], k) => s + x * pts[(k + 1) % pts.length][1] - pts[(k + 1) % pts.length][0] * y, 0) / 2;

    let down: [number, number] | null = null;
    const onDown = (ev: PointerEvent) => void (down = [ev.clientX, ev.clientY]);
    const onUp = (ev: PointerEvent) => {
      if (ev.button !== 0 || !down || Math.hypot(ev.clientX - down[0], ev.clientY - down[1]) > 4) return; // a pan, not a click
      if (pts.length > 2 && near(pts[0], ev, 10)) return finish(true);
      const p = pick(ev, true);
      if (p && !(pts.length && near(pts[pts.length - 1], ev, 6))) pts.push(p), redraw(p);
    };
    const onMove = (ev: PointerEvent) => {
      const p = pts.length ? pick(ev, false) : null;
      if (p) redraw(p);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') finish(false);
      else if (ev.key === 'Enter') finish(true);
      else if (ev.key === 'Backspace' && pts.length && !(ev.target instanceof HTMLInputElement)) ev.preventDefault(), pts.pop(), redraw();
    };
    const onDbl = () => finish(true);
    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('dblclick', onDbl);
    window.addEventListener('keydown', onKey);
    el.style.cursor = 'crosshair';

    let open = true;
    function finish(close: boolean, silent = false) {
      if (!open || (close && (pts.length < 3 || Math.abs(area()) < 1))) return; // closing needs a real polygon
      open = false;
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('dblclick', onDbl);
      window.removeEventListener('keydown', onKey);
      el.style.cursor = '';
      scene.remove(line, dots);
      geo.dispose();
      (line.material as THREE.Material).dispose();
      (dots.material as THREE.Material).dispose();
      controls.enableRotate = true;
      if (!silent) {
        place(true);
        done(close ? pts.map(([x, y]) => [x, y]) : null);
      }
    }
    return () => finish(false, true);
  }

  return { show, setColor, setReference, setBed, setScaleBar, draw, reframe: () => place(true) };
}

// ---------- real-size reference objects (mm, z up, resting on z = 0) ----------

// No env map in the scene, so keep metalness low or metals render near-black.
const mat = (color: number, metalness = 0, roughness = 0.6) => new THREE.MeshStandardMaterial({ color, metalness, roughness });

/** Rounded-corner slab w (x) × d (y) × t (z), centred in x/y, from z0 up. */
function slab(w: number, d: number, t: number, r: number, z0 = 0) {
  const s = new THREE.Shape();
  const [x, y] = [-w / 2, -d / 2];
  s.absarc(x + w - r, y + r, r, -Math.PI / 2, 0);
  s.absarc(x + w - r, y + d - r, r, 0, Math.PI / 2);
  s.absarc(x + r, y + d - r, r, Math.PI / 2, Math.PI);
  s.absarc(x + r, y + r, r, Math.PI, Math.PI * 1.5);
  return new THREE.ExtrudeGeometry(s, { depth: t, bevelEnabled: false, curveSegments: 6 }).translate(0, 0, z0);
}

/** Upright cylinder (or frustum) from z0 to z0 + h. */
function cyl(rBottom: number, h: number, z0 = 0, rTop = rBottom) {
  return new THREE.CylinderGeometry(rTop, rBottom, h, 48).rotateX(Math.PI / 2).translate(0, 0, z0 + h / 2);
}

function buildReference(kind: string): THREE.Mesh[] {
  const M = (g: THREE.BufferGeometry, m: THREE.Material) => new THREE.Mesh(g, m);
  switch (kind) {
    case 'card': // ISO/IEC 7810 ID-1, long side front-to-back
      return [
        M(slab(53.98, 85.6, 0.76, 3.18), mat(0x2f6fb0, 0.1, 0.45)),
        M(slab(8.5, 11, 0.08, 1.2, 0.76).translate(-12, -25, 0), mat(0xd4af37, 0.3, 0.35)), // chip, at the front so it shows
        M(new THREE.BoxGeometry(9, 85.6 - 0.2, 0.06).translate(18, 0, 0.79), mat(0x1d1d1f, 0, 0.4)), // stripe
      ];
    case 'coin': // 1 €: nickel-brass ring, cupronickel centre
      return [M(cyl(23.25 / 2, 2.33), mat(0xc9a640, 0.3, 0.4)), M(cyl(8.125, 2.37, -0.02), mat(0xc8ccd0, 0.3, 0.35))];
    case 'battery': // AA, standing
      return [
        M(cyl(7.25, 34), mat(0x1b1b1b, 0.2, 0.4)),
        M(cyl(7.25, 15, 34), mat(0xb87333, 0.3, 0.4)),
        M(cyl(2.75, 1.5, 49), mat(0xc8ccd0, 0.3, 0.35)), // + terminal
      ];
    case 'phone':
      return [M(slab(71.5, 147, 7.8, 9), mat(0x1c1d21, 0.3, 0.35)), M(slab(66, 141, 0.1, 7, 7.8), mat(0x0b1a2a, 0.1, 0.15))];
    case 'can': // 330 ml soda can, standing
      return [
        M(cyl(30, 6, 0, 33), mat(0xc8ccd0, 0.3, 0.35)),
        M(cyl(33, 106, 6), mat(0xb3261e, 0.3, 0.4)),
        M(cyl(33, 10, 112, 29), mat(0xc8ccd0, 0.3, 0.35)),
      ];
    default:
      return [];
  }
}
