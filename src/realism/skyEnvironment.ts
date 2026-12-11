import * as THREE from 'three';
import { Sky } from 'three/addons/objects/Sky.js';

export interface SkySample {
  /** Unit vector pointing from the world toward the sun. */
  sunDir: THREE.Vector3;
  sunColor: THREE.Color;
  zenith: THREE.Color;
  horizon: THREE.Color;
  night01: number;
  day01: number;
}

const CLOUD_VERT = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = normalize( position );
    vec4 mv = modelViewMatrix * vec4( position, 1.0 );
    gl_Position = projectionMatrix * mv;
    gl_Position.z = gl_Position.w; // pin to far plane
  }
`;

// Lightweight volumetric cloud slab raymarch (FBM density + sun silver-lining + ambient).
const CLOUD_FRAG = /* glsl */ `
  precision highp float;
  varying vec3 vDir;
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform vec3 uZenith;
  uniform float uCover;
  uniform float uTime;
  uniform float uNight;
  uniform int uSteps;
  float hash( vec3 p ) { return fract( sin( dot( p, vec3( 127.1, 311.7, 74.7 ) ) ) * 43758.5453 ); }
  float noise( vec3 p ) {
    vec3 i = floor( p ), f = fract( p );
    f = f * f * ( 3.0 - 2.0 * f );
    float n000 = hash( i ), n100 = hash( i + vec3( 1, 0, 0 ) );
    float n010 = hash( i + vec3( 0, 1, 0 ) ), n110 = hash( i + vec3( 1, 1, 0 ) );
    float n001 = hash( i + vec3( 0, 0, 1 ) ), n101 = hash( i + vec3( 1, 0, 1 ) );
    float n011 = hash( i + vec3( 0, 1, 1 ) ), n111 = hash( i + vec3( 1, 1, 1 ) );
    return mix( mix( mix( n000, n100, f.x ), mix( n010, n110, f.x ), f.y ),
                mix( mix( n001, n101, f.x ), mix( n011, n111, f.x ), f.y ), f.z );
  }
  float fbm( vec3 p ) {
    float a = 0.5, s = 0.0;
    for ( int i = 0; i < 4; i ++ ) { s += a * noise( p ); p = p * 2.03 + 11.3; a *= 0.5; }
    return s;
  }
  float density( vec3 p ) {
    vec3 q = p * 0.0016 + vec3( uTime * 0.004, 0.0, uTime * 0.002 );
    float base = fbm( q );
    float cov = mix( 0.62, 0.28, uCover );
    float d = smoothstep( cov, cov + 0.28, base );
    float h = clamp( ( p.y - 500.0 ) / 900.0, 0.0, 1.0 );
    return d * smoothstep( 0.0, 0.15, h ) * ( 1.0 - smoothstep( 0.75, 1.0, h ) );
  }
  void main() {
    vec3 dir = normalize( vDir );
    if ( dir.y < 0.015 || uCover < 0.02 ) discard;
    float t0 = 500.0 / max( dir.y, 0.02 );
    float t1 = 1400.0 / max( dir.y, 0.02 );
    float dt = ( t1 - t0 ) / float( uSteps );
    float mu = clamp( dot( dir, uSunDir ), -1.0, 1.0 );
    float hg = 0.079 * ( 1.0 - 0.6 * 0.6 ) / pow( 1.0 + 0.6 * 0.6 - 2.0 * 0.6 * mu, 1.5 );
    vec3 ambient = mix( uZenith * 0.9 + vec3( 0.08 ), vec3( 0.06, 0.08, 0.14 ), uNight );
    float trans = 1.0;
    vec3 acc = vec3( 0.0 );
    float jitter = hash( vec3( gl_FragCoord.xy, 1.0 ) );
    for ( int i = 0; i < 24; i ++ ) {
      if ( i >= uSteps ) break;
      float t = t0 + ( float( i ) + jitter ) * dt;
      vec3 p = dir * t;
      float d = density( p );
      if ( d > 0.001 ) {
        float lightD = density( p + uSunDir * 220.0 ) * 0.6 + density( p + uSunDir * 520.0 ) * 0.4;
        float shade = exp( -lightD * 2.4 );
        vec3 sunLit = uSunColor * ( 0.55 + hg * 6.0 ) * shade * ( 1.0 - uNight * 0.92 );
        vec3 col = ambient * ( 0.55 + 0.45 * ( p.y - 500.0 ) / 900.0 ) + sunLit;
        float a = 1.0 - exp( -d * dt * 0.006 );
        acc += trans * a * col;
        trans *= 1.0 - a;
        if ( trans < 0.03 ) break;
      }
    }
    float horizonFade = smoothstep( 0.015, 0.16, dir.y );
    gl_FragColor = vec4( acc, ( 1.0 - trans ) * horizonFade * min( 1.0, uCover * 1.6 ) );
  }
`;

export class SkyEnvironment {
  readonly group = new THREE.Group();
  private sky: Sky;
  private envSky: Sky;
  private envScene = new THREE.Scene();
  private pmrem: THREE.PMREMGenerator | null = null;
  private envRT: THREE.WebGLRenderTarget | null = null;
  private cloudMat: THREE.ShaderMaterial;
  private cloudDome: THREE.Mesh;
  private stars: THREE.Points;
  private starMat: THREE.PointsMaterial;
  private lastEnvKey = '';
  private envCooldown = 0;
  readonly sample: SkySample = {
    sunDir: new THREE.Vector3(0.4, 0.8, 0.3),
    sunColor: new THREE.Color('#fff4e0'),
    zenith: new THREE.Color('#3f7cc4'),
    horizon: new THREE.Color('#9ec5e2'),
    night01: 0,
    day01: 1,
  };

  constructor(renderer: THREE.WebGLRenderer) {
    this.group.name = 'realism-sky';
    this.sky = new Sky();
    const skyMat = this.sky.material as THREE.ShaderMaterial;
    // Preetham Sky emits high HDR radiance. Scale it before the composer's ACES OutputPass so the
    // sky keeps blue/dusk gradients instead of clipping to white (and daytime stays below bloom threshold).
    skyMat.uniforms.uSkyExposure = { value: 0.32 };
    skyMat.fragmentShader = 'uniform float uSkyExposure;\n' + skyMat.fragmentShader.replace(
      'gl_FragColor = vec4( retColor, 1.0 );',
      'gl_FragColor = vec4( retColor * uSkyExposure, 1.0 );',
    );
    this.sky.scale.setScalar(1800);
    (this.sky.material as THREE.ShaderMaterial).depthWrite = false;
    this.sky.frustumCulled = false;
    this.sky.renderOrder = -100;
    // Second mesh sharing the same material renders into the PMREM environment scene.
    this.envSky = new Sky();
    this.envSky.material = this.sky.material;
    this.envSky.scale.setScalar(1000);
    this.envScene.add(this.envSky);

    this.cloudMat = new THREE.ShaderMaterial({
      vertexShader: CLOUD_VERT,
      fragmentShader: CLOUD_FRAG,
      side: THREE.BackSide,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      uniforms: {
        uSunDir: { value: new THREE.Vector3(0.4, 0.8, 0.3) },
        uSunColor: { value: new THREE.Color('#fff4e0') },
        uZenith: { value: new THREE.Color('#3f7cc4') },
        uCover: { value: 0.3 },
        uTime: { value: 0 },
        uNight: { value: 0 },
        uSteps: { value: 12 },
      },
    });
    this.cloudDome = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), this.cloudMat);
    this.cloudDome.scale.setScalar(1750);
    this.cloudDome.frustumCulled = false;
    this.cloudDome.renderOrder = -99;

    const starGeo = new THREE.BufferGeometry();
    const N = 900;
    const pos = new Float32Array(N * 3);
    let s = 1337;
    const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
    for (let i = 0; i < N; i++) {
      const u = rnd() * 2 - 1;
      const th = rnd() * Math.PI * 2;
      const r = Math.sqrt(Math.max(0, 1 - u * u));
      pos[i * 3] = Math.cos(th) * r * 1600;
      pos[i * 3 + 1] = Math.abs(u) * 1600 + 30;
      pos[i * 3 + 2] = Math.sin(th) * r * 1600;
    }
    starGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this.starMat = new THREE.PointsMaterial({ color: '#dfe9ff', size: 2.2, sizeAttenuation: false, transparent: true, opacity: 0, depthWrite: false, fog: false });
    this.stars = new THREE.Points(starGeo, this.starMat);
    this.stars.frustumCulled = false;
    this.stars.renderOrder = -98;
    this.group.add(this.sky, this.cloudDome, this.stars);
    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.setVisible(false);
  }

  setVisible(v: boolean): void {
    this.group.visible = v;
  }

  setClouds(enabled: boolean, steps: number): void {
    this.cloudDome.visible = enabled;
    this.cloudMat.uniforms.uSteps.value = steps;
  }

  /** Updates sky shader, IBL environment map, clouds & stars from visual weather. */
  update(
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    target: THREE.Vector3,
    v: { sunElevation: number; sunAzimuth: number; daylight01: number; night01: number; cloud01: number; fog01: number },
    sunColor: THREE.Color,
    dataMode: boolean,
    timeSec: number,
    dtSec: number,
    farRadius: number,
  ): SkySample {
    const elev = v.sunElevation;
    const az = v.sunAzimuth;
    const ce = Math.cos(elev);
    const dir = this.sample.sunDir.set(Math.cos(az) * ce, Math.sin(elev), Math.sin(az) * ce).normalize();
    const day = v.daylight01;
    const night = v.night01;
    this.sample.night01 = night;
    this.sample.day01 = day;
    this.sample.sunColor.copy(sunColor);

    const radius = Math.min(farRadius * 0.45, 1800);
    this.sky.scale.setScalar(radius);
    this.sky.position.copy(camera.position);
    this.cloudDome.scale.setScalar(radius * 0.97);
    this.cloudDome.position.copy(camera.position);
    this.stars.position.copy(camera.position);

    const skyU = (this.sky.material as THREE.ShaderMaterial).uniforms;
    skyU.sunPosition.value.copy(dir);
    const duskGlow = Math.max(0, 1 - Math.abs(elev - 0.03) / 0.2) * (1 - night);
    skyU.turbidity.value = 2.6 + v.cloud01 * 4.5 + v.fog01 * 4;
    skyU.rayleigh.value = dataMode ? 0.6 : 1.05 + duskGlow * 1.1;
    skyU.mieCoefficient.value = 0.003 + v.fog01 * 0.014 + v.cloud01 * 0.004;
    skyU.mieDirectionalG.value = 0.8;
    skyU.uSkyExposure.value = 0.3 + duskGlow * 0.05 + night * 0.28;

    // Approximate zenith/horizon for fog & water reflection matching the sky mood.
    const dusk = Math.max(0, 1 - Math.abs(elev - 0.04) / 0.22) * (1 - night);
    this.sample.zenith.set('#2f6fc0').lerp(new THREE.Color('#070d1e'), night).lerp(new THREE.Color('#5a6675'), v.cloud01 * 0.5 * (1 - night));
    this.sample.horizon.set('#bcd8ef').lerp(new THREE.Color('#e8a379'), dusk * 0.85).lerp(new THREE.Color('#0d1526'), night);
    if (dataMode) { this.sample.zenith.set('#6f93b8'); this.sample.horizon.set('#a9c4dc'); }

    const cu = this.cloudMat.uniforms;
    cu.uSunDir.value.copy(dir);
    cu.uSunColor.value.copy(sunColor);
    cu.uZenith.value.copy(this.sample.zenith);
    cu.uCover.value = dataMode ? 0 : v.cloud01;
    cu.uNight.value = night;
    cu.uTime.value = timeSec;
    this.starMat.opacity = dataMode ? 0 : night * (1 - v.cloud01 * 0.85) * 0.9;
    this.stars.visible = this.starMat.opacity > 0.02;

    scene.environmentIntensity = dataMode ? 0.7 : 0.22 + day * 0.38 + night * 0.1;

    // Throttled IBL refresh: only when the sky actually changed meaningfully.
    this.envCooldown -= dtSec;
    const key = `${Math.round(elev * 40)}:${Math.round(az * 20)}:${Math.round(v.cloud01 * 8)}:${Math.round(night * 8)}:${dataMode ? 1 : 0}`;
    if (this.pmrem && key !== this.lastEnvKey && this.envCooldown <= 0) {
      this.lastEnvKey = key;
      this.envCooldown = 0.4;
      const prev = this.envRT;
      this.envRT = this.pmrem.fromScene(this.envScene, 0.02, 1, 5000);
      scene.environment = this.envRT.texture;
      prev?.dispose();
    }
    // Keep target referenced for API symmetry / future cascades.
    void target;
    return this.sample;
  }

  onContextRestore(renderer: THREE.WebGLRenderer): void {
    this.pmrem?.dispose();
    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.envRT?.dispose();
    this.envRT = null;
    this.lastEnvKey = '';
  }

  dispose(): void {
    this.sky.geometry.dispose();
    (this.sky.material as THREE.Material).dispose();
    this.cloudDome.geometry.dispose();
    this.cloudMat.dispose();
    this.stars.geometry.dispose();
    this.starMat.dispose();
    this.envRT?.dispose();
    this.pmrem?.dispose();
  }
}
