// Town buildings: one merged mesh per chunk (towns/buildingMesh.ts).
//   DEPTH_ONLY: shadow-map variant.

#include <common>
#ifndef DEPTH_ONLY
#include <shadowmap_pars_vertex>
#endif

// Normal (signed bytes, w = the building's weathering seed), sRGB colour with
// the material id in alpha, and info (cm; see INFO_* in buildingMesh.ts).
attribute vec4 aNormal;
attribute vec4 aColor;
attribute vec4 aInfo;

#ifndef DEPTH_ONLY
varying vec3 vWorldPos;
varying vec3 vNormal;
varying vec3 vColor;
varying float vMat;
// Height above the floor, position along the face, distances to the wall's corners (m).
varying vec4 vInfo;
varying float vSeed;
#endif

void main() {
  vec4 worldPosition = modelMatrix * vec4(position, 1.0);
  vec4 mvPosition = viewMatrix * worldPosition;
  gl_Position = projectionMatrix * mvPosition;
#ifndef DEPTH_ONLY
  // Chunk meshes are only translated, so model normals are world normals.
  vec3 worldNormal = normalize(aNormal.xyz);
  vNormal = worldNormal;
  vWorldPos = worldPosition.xyz;
  vColor = pow(aColor.rgb, vec3(2.2));
  vMat = floor(aColor.a * 255.0 + 0.5);
  vInfo = vec4((aInfo.x - INFO_OFFSET_Y) * 0.01, (aInfo.y - INFO_OFFSET_U) * 0.01, aInfo.z * 0.01, aInfo.w * 0.01);
  vSeed = aNormal.w;
  vec3 transformedNormal = (viewMatrix * vec4(worldNormal, 0.0)).xyz;
  #include <shadowmap_vertex>
  #if defined( USE_SHADOWMAP ) && NUM_SUN_LIGHT_SHADOWS > 0
    vSunShadowWorldNormal = worldNormal;
  #endif
#endif
}
