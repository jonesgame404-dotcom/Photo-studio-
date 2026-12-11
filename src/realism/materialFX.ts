import * as THREE from 'three';

/**
 * Shared physically-based surface detail injected into MeshStandardMaterial:
 *  - world-space macro albedo variation (breaks up flat procedural colors)
 *  - seasonal snow accumulation on upward-facing surfaces (roughness + albedo)
 *  - rain wetness / puddle darkening + low roughness on horizontal surfaces
 * All effects are driven by shared uniforms so a whole city updates in O(1).
 */
export interface MaterialFXState {
  enabled: boolean;
  snow01: number;
  wet01: number;
  macro01: number;
}

export const materialFXUniforms = {
  uCbpFxEnabled: { value: 0 },
  uCbpSnow: { value: 0 },
  uCbpWet: { value: 0 },
  uCbpMacro: { value: 0.6 },
};

export function updateMaterialFXUniforms(s: MaterialFXState): void {
  materialFXUniforms.uCbpFxEnabled.value = s.enabled ? 1 : 0;
  materialFXUniforms.uCbpSnow.value = THREE.MathUtils.clamp(s.snow01, 0, 1);
  materialFXUniforms.uCbpWet.value = THREE.MathUtils.clamp(s.wet01, 0, 1);
  materialFXUniforms.uCbpMacro.value = s.macro01;
}

export interface PatchOptions {
  /** Multiplier for how readily snow settles (0 = never, 1 = full). */
  snow?: number;
  /** Multiplier for wetness response. */
  wet?: number;
  /** Macro color variation strength 0..1. */
  macro?: number;
}

const patched = new WeakSet<THREE.Material>();

export function patchStandardMaterial(mat: THREE.Material, opts: PatchOptions = {}): void {
  const std = mat as THREE.MeshStandardMaterial;
  if (!std.isMeshStandardMaterial || patched.has(std)) return;
  patched.add(std);
  const snow = opts.snow ?? 1;
  const wet = opts.wet ?? 1;
  const macro = opts.macro ?? 0.6;
  const key = `cbp-fx:${snow.toFixed(2)}:${wet.toFixed(2)}:${macro.toFixed(2)}`;

  std.onBeforeCompile = (shader) => {
    shader.uniforms.uCbpFxEnabled = materialFXUniforms.uCbpFxEnabled;
    shader.uniforms.uCbpSnow = materialFXUniforms.uCbpSnow;
    shader.uniforms.uCbpWet = materialFXUniforms.uCbpWet;
    shader.uniforms.uCbpMacro = materialFXUniforms.uCbpMacro;
    shader.uniforms.uCbpSnowAmt = { value: snow };
    shader.uniforms.uCbpWetAmt = { value: wet };
    shader.uniforms.uCbpMacroAmt = { value: macro };

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        varying vec3 vCbpWorldPos;
        varying vec3 vCbpWorldNormal;`)
      .replace('#include <project_vertex>', `#include <project_vertex>
        {
          vec4 cbpWP = vec4( transformed, 1.0 );
          vec3 cbpN = objectNormal;
          #ifdef USE_INSTANCING
            cbpWP = instanceMatrix * cbpWP;
            cbpN = mat3( instanceMatrix ) * cbpN;
          #endif
          cbpWP = modelMatrix * cbpWP;
          vCbpWorldPos = cbpWP.xyz;
          vCbpWorldNormal = normalize( mat3( modelMatrix ) * cbpN );
        }`);

    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform float uCbpFxEnabled;
        uniform float uCbpSnow;
        uniform float uCbpWet;
        uniform float uCbpMacro;
        uniform float uCbpSnowAmt;
        uniform float uCbpWetAmt;
        uniform float uCbpMacroAmt;
        varying vec3 vCbpWorldPos;
        varying vec3 vCbpWorldNormal;
        float cbpHash( vec2 p ) { return fract( sin( dot( p, vec2( 127.1, 311.7 ) ) ) * 43758.5453123 ); }
        float cbpNoise( vec2 p ) {
          vec2 i = floor( p ), f = fract( p );
          vec2 u = f * f * ( 3.0 - 2.0 * f );
          return mix( mix( cbpHash( i ), cbpHash( i + vec2( 1.0, 0.0 ) ), u.x ),
                      mix( cbpHash( i + vec2( 0.0, 1.0 ) ), cbpHash( i + vec2( 1.0, 1.0 ) ), u.x ), u.y );
        }`)
      .replace('void main() {', `void main() {
        float cbpSnowMask = 0.0;
        float cbpWetMask = 0.0;`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        if ( uCbpFxEnabled > 0.5 ) {
          float up = clamp( vCbpWorldNormal.y, 0.0, 1.0 );
          float macro = cbpNoise( vCbpWorldPos.xz * 0.018 );
          diffuseColor.rgb *= 1.0 + ( macro - 0.5 ) * 0.28 * uCbpMacro * uCbpMacroAmt;
          float edge = cbpNoise( vCbpWorldPos.xz * 0.4 ) - 0.5;
          cbpSnowMask = clamp( uCbpSnow * uCbpSnowAmt * smoothstep( 0.5, 0.82, up + edge * 0.28 ), 0.0, 1.0 );
          diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.83, 0.88, 0.95 ), cbpSnowMask );
          cbpWetMask = clamp( uCbpWet * uCbpWetAmt * ( 1.0 - cbpSnowMask ) * smoothstep( 0.35, 0.9, up ), 0.0, 1.0 );
          diffuseColor.rgb *= 1.0 - 0.30 * cbpWetMask;
        }`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        if ( uCbpFxEnabled > 0.5 ) {
          roughnessFactor = mix( roughnessFactor, 0.6, cbpSnowMask );
          roughnessFactor = mix( roughnessFactor, 0.1, cbpWetMask * 0.85 );
        }`);
  };
  std.customProgramCacheKey = () => key;
  std.needsUpdate = true;
}

export function patchObjectMaterials(root: THREE.Object3D, opts: PatchOptions = {}): void {
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) patchStandardMaterial(m, opts);
  });
}

/** Test-only introspection. */
export function isPatched(mat: THREE.Material): boolean {
  return patched.has(mat);
}
