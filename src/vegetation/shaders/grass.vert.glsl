// Grass blades around the camera. No per-blade data exists anywhere: blade
// k of a ring sits in world cell uCell0 + (k % N, k / N) and everything about
// it (jitter, height, lean, facing) comes from a hash of that cell, so blades
// stay put while the ring follows the camera. Height, slope and climate are
// read from a small terrain window (a copy of the loaded chunks' data around
// the camera, with the region biome weights); density, height and colour
// follow the same biome weights and grass colours as the terrain shader, so
// the blades match the ground they grow on.
// Prepended: biomeGlsl() (biomeWeights(), grassParams(), the material table).

#include <common>
#include <shadowmap_pars_vertex>

uniform highp sampler2D uGrassHeight;
uniform sampler2D uGrassNormal;
uniform sampler2D uGrassClimate;
uniform sampler2D uGrassBiomeA;
uniform sampler2D uGrassBiomeB;
// Town surface mask (world/pads.ts): r, g = signed distances to streets and footprints.
uniform sampler2D uGrassSurface;
uniform highp sampler2DArray uDetail;
uniform vec3 uViewPos;
uniform float uTime;
uniform vec2 uWind;

uniform float uSpacing;
uniform int uGridN;
uniform ivec2 uCell0;
// Mesh-local position of cell uCell0's corner.
uniform vec2 uOffset;
// Distance covered by the inner ring (0: none).
uniform float uInner;
// x, y: density thins over this distance range, z: to this fraction;
// w: blades shrink away from here out to the ring radius.
uniform vec4 uThin;
uniform float uRadius;
uniform float uWidth;

varying vec3 vWorldPos;
varying vec3 vNormal;
varying vec3 vColor;
varying float vLevel;

uvec2 pcg2d(uvec2 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * 1664525u;
  v.y += v.x * 1664525u;
  v ^= v >> 16u;
  v.x += v.y * 1664525u;
  v.y += v.x * 1664525u;
  v ^= v >> 16u;
  return v;
}

vec4 unit4(uvec2 h) {
  return vec4(h.x & 0xffffu, h.x >> 16u, h.y & 0xffffu, h.y >> 16u) / 65535.0;
}

float windowTexel(ivec2 c) {
  return texelFetch(uGrassHeight, c, 0).r;
}

// Height of the drawn (L0) terrain at a mesh-local position: the same
// triangles as the terrain grid.
float windowHeight(vec2 p) {
  vec2 u = p / CELL_SIZE_F;
  ivec2 c = ivec2(floor(u));
  vec2 f = u - vec2(c);
  float h00 = windowTexel(c);
  float h11 = windowTexel(c + ivec2(1, 1));
  if (f.y >= f.x) {
    float h01 = windowTexel(c + ivec2(0, 1));
    return h00 + (h11 - h01) * f.x + (h01 - h00) * f.y;
  }
  float h10 = windowTexel(c + ivec2(1, 0));
  return h00 + (h10 - h00) * f.x + (h11 - h10) * f.y;
}

// Bilinear distances to the nearest street (x) and footprint (y) at a
// mesh-local position, in m (as grassAllowed in world/pads.ts).
vec2 windowTown(vec2 p) {
  vec2 u = p / CELL_SIZE_F;
  ivec2 c = ivec2(floor(u));
  vec2 f = u - vec2(c);
  vec2 s00 = texelFetch(uGrassSurface, c, 0).rg;
  vec2 s10 = texelFetch(uGrassSurface, c + ivec2(1, 0), 0).rg;
  vec2 s01 = texelFetch(uGrassSurface, c + ivec2(0, 1), 0).rg;
  vec2 s11 = texelFetch(uGrassSurface, c + ivec2(1, 1), 0).rg;
  vec2 s = mix(mix(s00, s10, f.x), mix(s01, s11, f.x), f.y);
  return s * (255.0 / SURFACE_SCALE) - SURFACE_RANGE;
}

void main() {
  int gi = gl_InstanceID % uGridN;
  int gj = gl_InstanceID / uGridN;
  uvec2 h1 = pcg2d(uvec2(uCell0 + ivec2(gi, gj)));
  vec4 r1 = unit4(h1);
  vec4 r2 = unit4(pcg2d(h1));
  vec2 local = uOffset + (vec2(gi, gj) + r1.xy) * uSpacing;
  vec3 root = (modelMatrix * vec4(local.x, 0.0, local.y, 1.0)).xyz;
  vec2 toCam = root.xz - uViewPos.xz;
  float d = length(toCam);
  if (d > uRadius || d < uInner) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    return;
  }

  // Samples of unloaded chunks hold -1e4: no grass there.
  float h = windowHeight(local);
  ivec2 tc = ivec2(floor(local / CELL_SIZE_F + 0.5));
  vec4 nt = texelFetch(uGrassNormal, tc, 0);
  vec4 cl = texelFetch(uGrassClimate, tc, 0);
  vec2 nxz = nt.rg * 2.0 - 1.0;
  vec3 groundN = vec3(nxz.x, sqrt(max(0.0, 1.0 - dot(nxz, nxz))), nxz.y);
  float slope = 1.0 - groundN.y;
  float flow = nt.b;
  float t0 = mix(TEMP_MIN, TEMP_MAX, cl.r);
  float variation = cl.a;
  vec4 wA;
  vec4 wB;
  vec3 wO;
  biomeWeights(texelFetch(uGrassBiomeA, tc, 0), texelFetch(uGrassBiomeB, tc, 0), t0, h, slope, wA, wB, wO);
  // No blades under the alpine snow (the terrain's snow line).
  float snowLine = wO.x * (1.0 - smoothstep(SNOW_T.x, SNOW_T.y, temperatureAt(t0, h)));
  vec4 pGrass;
  vec4 pBlades;
  grassParams(wA, wB, vec3(wO.x - snowLine, wO.yz), pGrass, pBlades);

  // Grass grows where the terrain shows grass: per biome (BIOME_MATERIALS
  // bladeDensity), not on rock or in stream beds, and not at the waterline.
  float density = pBlades.y
                * (1.0 - smoothstep(0.26, 0.38, slope))
                * (1.0 - smoothstep(0.35, 0.7, flow))
                * step(0.2, h);
  // None on streets or footprints.
  vec2 town = windowTown(local);
  density *= step(GRASS_CLEARANCE, min(town.x, town.y));
  density *= mix(1.0, uThin.z, smoothstep(uThin.x, uThin.y, d));
  if (r1.z >= density) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    return;
  }

  // Blade shape: tall in grassland and marsh, short on forest floors and in the tundra.
  float tall = pBlades.x / max(pBlades.y, 1e-3);
  float bladeH = tall * (0.55 + 0.9 * r1.w) * (1.0 - smoothstep(uThin.w, uRadius + 0.01, d));
  float level = position.y;
  float yaw = r2.x * 6.2831853;
  vec2 facing = vec2(cos(yaw), sin(yaw));
  vec2 across = vec2(-facing.y, facing.x);
  // Lean and wind bend the blade more toward the tip.
  float bend = level * level;
  float gust = sin(uTime * 1.9 + dot(root.xz, vec2(0.13, 0.09))) * 0.5 + 0.55 + 0.25 * sin(uTime * 4.3 + r2.y * 6.28);
  vec2 lean = facing * (0.12 + 0.3 * r2.z) + uWind * gust * 0.45;
  vec3 p = vec3(local.x, h - 0.03, local.y);
  p.xz += across * position.x * uWidth * (0.7 + 0.6 * r2.w);
  p.y += level * bladeH * (1.0 - 0.25 * bend);
  p.xz += lean * bend * bladeH;

  // Ground colour as the terrain computes it (biome grass colours).
  vec3 col = layerColor(pGrass, GRASS_DEFAULT);
  col *= 0.8 + 0.4 * variation;
  float macro2 = textureLod(uDetail, vec3(root.xz / 1024.0 + 0.37, 1.0), 3.0).b;
  col = mix(col, col * vec3(1.15, 1.05, 0.7), macro2 * 0.6);
  // Darker at the root, lighter and a little yellower at the tip; some
  // blades a shade off.
  col *= mix(0.55, 1.2, level) * (0.85 + 0.3 * r2.y);
  col = mix(col, col * vec3(1.12, 1.05, 0.75), level * 0.4);

  vec4 worldPosition = modelMatrix * vec4(p, 1.0);
  vec4 mvPosition = viewMatrix * worldPosition;
  gl_Position = projectionMatrix * mvPosition;
  // Mostly the ground's normal (so the lawn shades like the terrain), a bit
  // of the blade's own facing for texture.
  vec3 bladeN = normalize(vec3(facing.x, 0.4, facing.y));
  vec3 worldNormal = normalize(mix(groundN, bladeN, 0.3));
  vNormal = worldNormal;
  vColor = col;
  vLevel = level;
  vWorldPos = worldPosition.xyz;
  vec3 transformedNormal = (viewMatrix * vec4(worldNormal, 0.0)).xyz;
  #include <shadowmap_vertex>
  #if defined( USE_SHADOWMAP ) && NUM_SUN_LIGHT_SHADOWS > 0
    vSunShadowWorldNormal = worldNormal;
  #endif
}
