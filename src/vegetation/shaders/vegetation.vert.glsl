// Instanced vegetation. One source for every level of detail and pass:
//   VEG_LOD 0: full-detail model from vertex attributes,
//   VEG_LOD 1/2: simplified / distant model pulled from uModels by gl_VertexID.
//   DEPTH_ONLY: shadow-map variant (same placement, LOD choice and wind).
// Each instance is drawn by exactly one level: the choice depends only on
// its distance to the main camera (uViewPos), never on the camera of the
// current pass, so the shadow and mirror passes agree with the main view.

#include <common>
#ifndef DEPTH_ONLY
#include <shadowmap_pars_vertex>
#endif

// Per instance (see species.ts): mesh-local position + scale; yaw, species, tint, shape.
// For trees the tint also picks the model variant: floor(tint * TREE_VARIANTS),
// exact in float32, so it matches the CPU's choice for the detail draws.
attribute vec4 iPosScale;
attribute vec4 iParams;

uniform vec3 uViewPos;
// Per species: detail end, simple end, distant end (0 = none), unused.
uniform vec4 uRanges[SPECIES_COUNT];
uniform vec3 uTintA[SPECIES_COUNT];
uniform vec3 uTintB[SPECIES_COUNT];
uniform float uTime;
// xy: wind direction, z: sway at the top of a plant of scale 1 (m).
uniform vec3 uWind;

#if VEG_LOD == 0
attribute vec4 aColor;
attribute float aWind;
#else
uniform highp sampler2D uModels;
uniform int uModelRow;
#endif

#ifndef DEPTH_ONLY
varying vec3 vWorldPos;
varying vec3 vNormal;
varying vec3 vColor;
varying float vFoliage;
#endif

float vegFade(float d, float end) {
  return 1.0 - smoothstep(end * (1.0 - FADE_FRACTION), end, d);
}

// Whether this level draws an instance at distance d, and its shrink factor.
bool vegSelect(vec4 r, float d, out float fade) {
  fade = 1.0;
#if VEG_LOD == 0
  return d < r.x;
#elif VEG_LOD == 1
  if (d < r.x || d >= r.y) return false;
  if (r.z <= 0.0) fade = vegFade(d, r.y);
  return true;
#else
  if (d < r.y || d >= r.z) return false;
  fade = vegFade(d, r.z);
  return true;
#endif
}

void main() {
  int species = int(iParams.y + 0.5);
  float tintT = iParams.z;
  int variant = 0;
  if (species == SP_CONIFER || species == SP_BROADLEAF || species == SP_JUNGLE) {
    float t = iParams.z * float(TREE_VARIANTS);
    variant = min(int(t), TREE_VARIANTS - 1);
    tintT = t - float(variant);
  }
  vec3 origin = (modelMatrix * vec4(iPosScale.xyz, 1.0)).xyz;
  float dist = distance(origin, uViewPos);
  float fade;
  bool drawn = vegSelect(uRanges[species], dist, fade);
#if defined(DEPTH_ONLY) && VEG_LOD == 1
  // Simplified models leave the shadow pass past SIMPLE_SHADOW_END.
  drawn = drawn && dist < SIMPLE_SHADOW_END;
  fade *= vegFade(dist, SIMPLE_SHADOW_END);
#endif
  if (!drawn) {
    // Every vertex of the instance lands on one point: nothing is drawn.
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    return;
  }

  vec3 p;
  vec3 n;
  vec4 col;
  float w;
#if VEG_LOD == 0
  p = position;
  n = normal;
  col = aColor;
  w = aWind;
#else
  int row = uModelRow + (species * TREE_VARIANTS + variant) * 3;
  vec4 t0 = texelFetch(uModels, ivec2(gl_VertexID, row), 0);
  vec4 t1 = texelFetch(uModels, ivec2(gl_VertexID, row + 1), 0);
  vec4 t2 = texelFetch(uModels, ivec2(gl_VertexID, row + 2), 0);
  p = t0.xyz;
  w = t0.w;
  n = t1.xyz;
  col = vec4(t2.rgb, t1.w);
#endif

  // Per-instance proportions: rocks stretch and flatten, plants vary in slenderness.
  float shape = iParams.w;
  vec3 s3 = species == SP_ROCK
    ? vec3(mix(0.8, 1.5, shape), mix(1.15, 0.6, shape), 1.0)
    : vec3(mix(1.12, 0.9, shape), mix(0.9, 1.15, shape), mix(1.12, 0.9, shape));
  float scale = iPosScale.w * fade;
  p *= s3 * scale;
  n = n / s3;

  float c = cos(iParams.x);
  float s = sin(iParams.x);
  p.xz = vec2(c * p.x - s * p.z, s * p.x + c * p.z);
  n.xz = vec2(c * n.x - s * n.z, s * n.x + c * n.z);

  // Wind: slow sway of the whole plant plus leaf flutter.
  float ph = dot(origin.xz, vec2(0.035, 0.025));
  float sway = (sin(uTime * 0.9 + ph) * 0.65 + sin(uTime * 1.7 + ph * 1.3) * 0.35) * (0.6 + 0.4 * sin(uTime * 0.21 + ph * 0.2));
  p.xz += uWind.xy * (sway * uWind.z * w * iPosScale.w);
  p += col.a * w * 0.04 * iPosScale.w * sin(uTime * 6.0 + dot(p, vec3(3.1, 5.3, 4.7)) + ph) * vec3(1.0, 0.4, 1.0);

  vec4 worldPosition = vec4(origin + p, 1.0);
  vec4 mvPosition = viewMatrix * worldPosition;
  gl_Position = projectionMatrix * mvPosition;

#ifndef DEPTH_ONLY
  vec3 worldNormal = normalize(n);
  vec3 tint = mix(uTintA[species], uTintB[species], tintT);
  // Leaves, rocks and dead wood take the full instance tint; bark only a hint of it.
  float tintAmount = (col.a > 0.5 || species == SP_ROCK || species == SP_DEAD) ? 1.0 : 0.25;
  vColor = col.rgb * mix(vec3(1.0), tint, tintAmount);
  vFoliage = col.a;
  vNormal = worldNormal;
  vWorldPos = worldPosition.xyz;
  vec3 transformedNormal = (viewMatrix * vec4(worldNormal, 0.0)).xyz;
  #include <shadowmap_vertex>
  #if defined( USE_SHADOWMAP ) && NUM_SUN_LIGHT_SHADOWS > 0
    vSunShadowWorldNormal = worldNormal;
  #endif
#endif
}
