import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { SMAAPass } from 'three/addons/postprocessing/SMAAPass.js';
import type { ResolvedRealism } from './settings';

/** HDR color grade + vignette operating in linear space before ACES tone mapping. */
const GradeShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uEnabled: { value: 1 },
    uSaturation: { value: 1.07 },
    uContrast: { value: 1.045 },
    uVignette: { value: 0.34 },
    uWarm: { value: 0.015 },
    uNight: { value: 0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 ); }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uEnabled;
    uniform float uSaturation;
    uniform float uContrast;
    uniform float uVignette;
    uniform float uWarm;
    uniform float uNight;
    varying vec2 vUv;
    void main() {
      vec4 c = texture2D( tDiffuse, vUv );
      if ( uEnabled > 0.5 ) {
        float l = dot( c.rgb, vec3( 0.2126, 0.7152, 0.0722 ) );
        c.rgb = mix( vec3( l ), c.rgb, uSaturation );
        c.rgb = ( c.rgb - 0.18 ) * uContrast + 0.18;
        c.rgb *= vec3( 1.0 + uWarm, 1.0, 1.0 - uWarm * 0.8 );
        c.rgb = max( c.rgb, vec3( 0.0 ) );
        vec2 d = vUv - 0.5;
        float vig = 1.0 - dot( d, d ) * uVignette * 2.2;
        c.rgb *= clamp( vig, 0.0, 1.0 );
      }
      gl_FragColor = c;
    }
  `,
};

export class PostPipeline {
  private composer: EffectComposer | null = null;
  private renderPass: RenderPass | null = null;
  private gtao: GTAOPass | null = null;
  private gtaoCamera: THREE.PerspectiveCamera | null = null;
  private bloom: UnrealBloomPass | null = null;
  private grade: ShaderPass | null = null;
  private smaa: SMAAPass | null = null;
  private w = 1;
  private h = 1;
  private pr = 1;
  private cfg: ResolvedRealism | null = null;
  activePasses = 0;

  private ensure(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera): void {
    if (this.composer) return;
    this.composer = new EffectComposer(renderer);
    this.composer.setPixelRatio(this.pr);
    this.composer.setSize(this.w, this.h);
    this.renderPass = new RenderPass(scene, camera);
    this.composer.addPass(this.renderPass);

    // GTAO renders its own depth/normal G-buffer with its camera. Give it a layer-0-only clone so
    // the layer-1 sky/cloud/star domes never write depth and occlude the whole city.
    this.gtaoCamera = camera.clone();
    this.gtaoCamera.layers.set(0);
    this.gtao = new GTAOPass(scene, this.gtaoCamera, this.w * this.pr, this.h * this.pr);
    this.gtao.output = (GTAOPass as unknown as { OUTPUT: { Default: number } }).OUTPUT.Default;
    this.gtao.blendIntensity = 0.85;
    this.composer.addPass(this.gtao);

    this.bloom = new UnrealBloomPass(new THREE.Vector2(this.w, this.h), 0.24, 0.5, 1.05);
    this.composer.addPass(this.bloom);

    this.grade = new ShaderPass(GradeShader);
    this.composer.addPass(this.grade);

    this.composer.addPass(new OutputPass());

    this.smaa = new SMAAPass();
    this.composer.addPass(this.smaa);
    this.applyConfig();
  }

  private applyConfig(): void {
    const r = this.cfg;
    if (!r || !this.gtao || !this.bloom || !this.grade || !this.smaa) return;
    this.gtao.enabled = r.ao;
    if (r.ao) {
      this.gtao.updateGtaoMaterial({ radius: 3.0, distanceExponent: 1.2, thickness: 2.5, scale: 1.0, samples: r.aoSamples, screenSpaceRadius: false });
    }
    this.bloom.enabled = r.bloom;
    this.bloom.strength = r.bloomStrength;
    this.grade.enabled = true;
    this.grade.uniforms.uEnabled.value = r.grading ? 1 : 0;
    this.smaa.enabled = r.smaa;
    this.activePasses = [this.renderPass?.enabled, r.ao, r.bloom, true, true, r.smaa].filter(Boolean).length;
  }

  configure(r: ResolvedRealism): void {
    this.cfg = r;
    this.applyConfig();
  }

  setSize(w: number, h: number, pr: number): void {
    this.w = w; this.h = h; this.pr = pr;
    this.composer?.setPixelRatio(pr);
    this.composer?.setSize(w, h);
    this.gtao?.setSize(w * pr, h * pr);
  }

  setMood(night01: number, dataMode: boolean): void {
    if (this.bloom) {
      // Sunlit PBR walls routinely exceed 1.0 in HDR; keep daytime bloom for true emitters only.
      this.bloom.threshold = dataMode ? 10 : 1.75 - night01 * 0.85;
      this.bloom.strength = dataMode ? 0 : (this.cfg?.bloomStrength ?? 0.3) * (0.55 + night01 * 1.4);
    }
    if (!this.grade) return;
    this.grade.uniforms.uNight.value = night01;
    this.grade.uniforms.uWarm.value = dataMode ? 0 : 0.02 * (1 - night01) - 0.015 * night01;
    this.grade.uniforms.uVignette.value = dataMode ? 0 : 0.34;
  }

  render(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera, dt: number): void {
    this.ensure(renderer, scene, camera);
    if (this.gtaoCamera && this.gtao?.enabled) {
      this.gtaoCamera.copy(camera, false);
      this.gtaoCamera.layers.set(0);
      this.gtaoCamera.position.copy(camera.position);
      this.gtaoCamera.quaternion.copy(camera.quaternion);
      this.gtaoCamera.updateMatrixWorld();
    }
    this.composer!.render(dt);
  }

  /** Drop GPU passes so they are recreated cleanly after WebGL context loss. */
  invalidate(): void {
    this.dispose();
  }

  dispose(): void {
    this.gtao?.dispose();
    this.bloom?.dispose();
    this.grade?.dispose();
    this.smaa?.dispose();
    this.composer?.dispose();
    this.composer = null;
    this.renderPass = null;
    this.gtao = null;
    this.gtaoCamera = null;
    this.bloom = null;
    this.grade = null;
    this.smaa = null;
  }
}
