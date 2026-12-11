import * as THREE from 'three';

/**
 * WebGL2 hardware occlusion culling with temporal coherence for heavy placed 3D assets.
 *
 * Phase 1: opaque city occluders (layer 0) are rendered depth-only into a low-res depth target.
 * Phase 2: each candidate's world AABB is rasterized with ANY_SAMPLES_PASSED_CONSERVATIVE against
 *          that depth buffer (color/depth writes off). Results are read NEXT frame (no GPU stall),
 *          and a small hysteresis window prevents pop-in flicker when a box straddles an occluder.
 *
 * The CPU coherence logic is renderer-agnostic and unit-tested with a mock query driver.
 */
export interface OcclusionCandidate {
  id: number;
  box: THREE.Box3;
  /** Objects toggled based on visibility. */
  target: THREE.Object3D;
}

interface QueryDriver {
  create(): unknown;
  begin(q: unknown): void;
  end(): void;
  available(q: unknown): boolean;
  passed(q: unknown): boolean;
  delete(q: unknown): void;
}

interface Entry {
  q: unknown | null;
  pending: boolean;
  visible: boolean;
  missFrames: number;
}

export class CoherenceVisibility {
  private entries = new Map<number, Entry>();
  /** Frames an occluded box must stay occluded before hiding (avoids 1-frame query latency pop). */
  constructor(private hideAfter = 1) {}

  shouldSubmit(id: number): boolean {
    const e = this.entries.get(id);
    return !e || !e.pending;
  }

  markSubmitted(id: number, q: unknown): void {
    const e = this.entries.get(id) ?? { q: null, pending: false, visible: true, missFrames: 0 };
    e.q = q;
    e.pending = true;
    this.entries.set(id, e);
  }

  resolve(id: number, passed: boolean): boolean {
    const e = this.entries.get(id) ?? { q: null, pending: false, visible: true, missFrames: 0 };
    e.pending = false;
    if (passed) { e.visible = true; e.missFrames = 0; }
    else {
      e.missFrames++;
      if (e.missFrames >= this.hideAfter) e.visible = false;
    }
    this.entries.set(id, e);
    return e.visible;
  }

  visible(id: number): boolean { return this.entries.get(id)?.visible ?? true; }
  remove(id: number): void { this.entries.delete(id); }
  clear(): void { this.entries.clear(); }
}

export function frustumBoxVisible(frustum: THREE.Frustum, box: THREE.Box3): boolean {
  return frustum.intersectsBox(box);
}

export class WebGL2OcclusionCuller {
  readonly group = new THREE.Group();
  private boxMesh: THREE.Mesh;
  private depthRT: THREE.WebGLRenderTarget | null = null;
  private depthMat = (() => { const m = new THREE.MeshDepthMaterial(); m.colorWrite = false; return m; })();
  private driver: QueryDriver | null = null;
  private coherence = new CoherenceVisibility(2);
  private frustum = new THREE.Frustum();
  private projView = new THREE.Matrix4();
  private candidates: OcclusionCandidate[] = [];
  private w = 1;
  private h = 1;
  enabled = false;
  culledCount = 0;

  constructor(private renderer: THREE.WebGLRenderer, private scene: THREE.Scene) {
    const gl = renderer.getContext();
    const isGL2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
    if (isGL2) {
      const g = gl as WebGL2RenderingContext;
      this.driver = {
        create: () => g.createQuery()!,
        begin: (q) => g.beginQuery(g.ANY_SAMPLES_PASSED_CONSERVATIVE, q as WebGLQuery),
        end: () => g.endQuery(g.ANY_SAMPLES_PASSED_CONSERVATIVE),
        available: (q) => g.getQueryParameter(q as WebGLQuery, g.QUERY_RESULT_AVAILABLE) as boolean,
        passed: (q) => Boolean(g.getQueryParameter(q as WebGLQuery, g.QUERY_RESULT)),
        delete: (q) => g.deleteQuery(q as WebGLQuery),
      };
    }
    // Three's WebGLState.setMaterial() drives color/depth masks from material flags:
    // queries must neither write color nor inject their own AABB depth into the occluder buffer.
    const queryMat = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, depthTest: true });
    this.boxMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), queryMat);
    this.boxMesh.frustumCulled = false;
  }

  get supported(): boolean { return this.driver !== null; }

  setCandidates(list: OcclusionCandidate[]): void {
    this.candidates = list;
  }

  setSize(w: number, h: number): void {
    this.w = Math.max(1, Math.floor(w * 0.5));
    this.h = Math.max(1, Math.floor(h * 0.5));
    if (this.depthRT) this.depthRT.setSize(this.w, this.h);
  }

  /** Runs the depth pre-pass + bbox queries; toggles candidate visibility using last frame's results. */
  update(camera: THREE.PerspectiveCamera): void {
    if (!this.enabled || !this.driver || this.candidates.length === 0) {
      if (this.culledCount !== 0) { for (const c of this.candidates) c.target.visible = true; this.culledCount = 0; }
      return;
    }
    const r = this.renderer;
    const gl = r.getContext() as WebGL2RenderingContext;
    this.projView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projView);

    const prevRT = r.getRenderTarget();
    try {
      if (!this.depthRT) {
        this.depthRT = new THREE.WebGLRenderTarget(this.w, this.h, { depthBuffer: true, stencilBuffer: false });
        this.depthRT.depthTexture = new THREE.DepthTexture(this.w, this.h);
      }
      // 1) Depth-only pre-pass of opaque occluders (layer 0).
      const prevOverride = this.scene.overrideMaterial;
      const prevBg = this.scene.background;
      const prevShadow = r.shadowMap.enabled;
      const camMask = camera.layers.mask;
      camera.layers.set(0);
      this.scene.overrideMaterial = this.depthMat;
      this.scene.background = null;
      r.shadowMap.enabled = false;
      r.setRenderTarget(this.depthRT);
      r.clear(true, true, false);
      r.render(this.scene, camera);
      this.scene.overrideMaterial = prevOverride;
      this.scene.background = prevBg;
      r.shadowMap.enabled = prevShadow;
      camera.layers.mask = camMask;

      // 2) Resolve last frame's queries, then issue new bbox queries against the depth buffer.
      gl.colorMask(false, false, false, false);
      gl.depthMask(false);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      let culled = 0;
      for (const c of this.candidates) {
        const inFrustum = frustumBoxVisible(this.frustum, c.box);
        if (!inFrustum) { c.target.visible = false; culled++; continue; }
        // Poll any outstanding query.
        const drv = this.driver;
        const anyC = c as OcclusionCandidate & { __q?: unknown };
        if (anyC.__q && drv.available(anyC.__q)) {
          const vis = this.coherence.resolve(c.id, drv.passed(anyC.__q));
          drv.delete(anyC.__q);
          anyC.__q = undefined;
          c.target.visible = vis;
        } else if (!anyC.__q) {
          c.target.visible = this.coherence.visible(c.id);
        }
        if (!c.target.visible) culled++;
        if (this.coherence.shouldSubmit(c.id)) {
          const q = drv.create();
          this.boxMesh.position.copy(c.box.getCenter(new THREE.Vector3()));
          this.boxMesh.scale.copy(c.box.getSize(new THREE.Vector3())).multiplyScalar(1.02);
          this.boxMesh.updateMatrixWorld();
          drv.begin(q);
          r.render(this.boxMesh, camera);
          drv.end();
          this.coherence.markSubmitted(c.id, q);
          anyC.__q = q;
        }
      }
      this.culledCount = culled;
    } catch {
      // Any driver quirk: fail open (show everything) rather than hiding the city.
      for (const c of this.candidates) c.target.visible = true;
      this.enabled = false;
    } finally {
      gl.colorMask(true, true, true, true);
      gl.depthMask(true);
      r.setRenderTarget(prevRT);
      r.resetState();
    }
  }

  invalidate(): void {
    this.depthRT?.dispose();
    this.depthRT = null;
    this.coherence.clear();
  }

  dispose(): void {
    this.invalidate();
    this.boxMesh.geometry.dispose();
    (this.boxMesh.material as THREE.Material).dispose();
    this.depthMat.dispose();
  }
}
