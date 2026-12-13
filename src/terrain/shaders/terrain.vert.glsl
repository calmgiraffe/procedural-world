#include <common>
#include <shadowmap_pars_vertex>

uniform sampler2D uNormal;
varying vec2 vUv;
varying vec3 vWorldPos;

void main() {
  vec2 cell;
  vec3 local = terrainLocalPosition(position, cell);
  // Texel-centre uvs: interpolation between vertices stays inside the
  // texel grid, so the per-pixel normal is seamless across chunk borders.
  vUv = (cell + 0.5) / float(CHUNK_CELLS_I + 1);
  vec4 worldPosition = modelMatrix * vec4(local, 1.0);
  vWorldPos = worldPosition.xyz;
  vec4 mvPosition = viewMatrix * worldPosition;
  vec3 transformedNormal = vec3(0.0, 1.0, 0.0);
  #include <shadowmap_vertex>
  #if defined( USE_SHADOWMAP ) && NUM_SUN_LIGHT_SHADOWS > 0
    vec2 nxz = texelFetch(uNormal, ivec2(cell), 0).rg * 2.0 - 1.0;
    vSunShadowWorldNormal = vec3(nxz.x, sqrt(max(0.0, 1.0 - dot(nxz, nxz))), nxz.y);
  #endif
  gl_Position = projectionMatrix * mvPosition;
}
