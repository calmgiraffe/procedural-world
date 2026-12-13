// Water surface: a flat sea-level plane that follows the camera.
#include <common>
#include <shadowmap_pars_vertex>

uniform mat4 uMirrorMatrix;
varying vec3 vWorldPos;
varying vec4 vReflCoord;

void main() {
  vec4 worldPosition = modelMatrix * vec4(position, 1.0);
  vWorldPos = worldPosition.xyz;
  // Projective coordinates into the planar reflection (mirrored camera).
  vReflCoord = uMirrorMatrix * worldPosition;
  vec4 mvPosition = viewMatrix * worldPosition;
  vec3 transformedNormal = vec3(0.0, 1.0, 0.0);
  #include <shadowmap_vertex>
  #if defined( USE_SHADOWMAP ) && NUM_SUN_LIGHT_SHADOWS > 0
    vSunShadowWorldNormal = vec3(0.0, 1.0, 0.0);
  #endif
  gl_Position = projectionMatrix * mvPosition;
}
