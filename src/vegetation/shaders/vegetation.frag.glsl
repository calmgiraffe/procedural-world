// Vegetation surface: the terrain's lighting model (sun with shadows, sky and
// ground ambient, height fog), with wrapped diffuse and a little transmitted
// light for leaves. Prepended: three's common/shadow chunks and world.glsl.

varying vec3 vWorldPos;
varying vec3 vNormal;
varying vec3 vColor;
varying float vFoliage;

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
  float ndl = dot(N, uLightDir);
  float diffuse = mix(max(ndl, 0.0), max((ndl + 0.55) / 1.55, 0.0), vFoliage);
  // Sunlight through leaves when looking toward the sun.
  vec3 V = (cameraPosition - vWorldPos) / max(dist, 1e-3);
  float through = vFoliage * 0.3 * pow(max(dot(-V, uLightDir), 0.0), 4.0);
  // Leaves inside a crown see less of the sky.
  float ao = mix(1.0, 0.8, vFoliage);
  vec3 color = vColor * (uLightColor * (diffuse + through) * shadow + hemiAmbient(N) * ao);
  writeColor(applyFog(color, vWorldPos, dist));
}
