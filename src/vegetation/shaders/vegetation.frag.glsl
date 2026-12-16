// Vegetation surface: the terrain's lighting model (sun with shadows, sky and
// ground ambient, height fog), with the illustrative half-Lambert sun, a rim
// light, transmitted light for leaves, whose ambient leans towards the sky so undersides are never black. Prepended: three's common/shadow chunks and world.glsl.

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
  // Sunlight through the leaves: faces turned away from the sun glow a little,
  // more when looking toward the sun. Some of it survives the crown's own shadow.
  vec3 V = (cameraPosition - vWorldPos) / max(dist, 1e-3);
  float through = vFoliage * (0.16 * max(-ndl, 0.0) + 0.3 * pow(max(dot(-V, uLightDir), 0.0), 4.0));
  // Leaves scatter skylight to each other: their ambient moves part way to the sky's.
  vec3 ambient = mix(hemiAmbient(N), hemiAmbient(vec3(0.0, 1.0, 0.0)), 0.35 * vFoliage);
  float ao = mix(1.0, 0.9, vFoliage);
  vec3 color = vColor * (uLightColor * (styleSun(ndl, shadow) + through * 0.6 * mix(0.35, 1.0, shadow)) + ambient * ao * 0.62);
  color += styleRim(N, V) * mix(0.4, 1.0, shadow) * vColor * 2.5;
  writeColor(applyFog(color, vWorldPos, dist));
}
