// Grass blades: lit like the terrain beneath, plus light shining through
// thin blades. Prepended: three's common/shadow chunks and world.glsl.

varying vec3 vWorldPos;
varying vec3 vNormal;
varying vec3 vColor;
varying float vLevel;

void writeColor(vec3 c) {
  gl_FragColor = vec4(c, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}

void main() {
  vec3 N = normalize(vNormal);
  float dist = length(vWorldPos - cameraPosition);
  float shadow = 1.0;
  #if defined( USE_SHADOWMAP ) && NUM_SUN_LIGHT_SHADOWS > 0
    shadow = getSunShadow(sunShadowMap[0], sunLightShadows[0], 0);
  #endif
  float ndl = max(dot(N, uLightDir), 0.0);
  vec3 V = (cameraPosition - vWorldPos) / max(dist, 1e-3);
  float through = 0.35 * pow(max(dot(-V, uLightDir), 0.0), 3.0) * vLevel;
  // Blades shade each other toward the root.
  float ao = mix(0.6, 1.0, vLevel);
  vec3 color = vColor * (uLightColor * (ndl * mix(0.75, 1.0, vLevel) + through) * shadow + hemiAmbient(N) * ao);
  writeColor(applyFog(color, vWorldPos, dist));
}
