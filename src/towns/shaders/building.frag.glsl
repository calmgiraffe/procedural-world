// Town buildings: the world lighting model (sun with shadows, sky and ground
// ambient, height fog) on vertex colours, with procedural surface detail per
// material (see MAT_* in towns/buildingMesh.ts). Interior surfaces see little
// of the sky. Prepended: three's common/shadow chunks and world.glsl.
// Horizontal pattern periods divide 1024 m (floating origin).

varying vec3 vWorldPos;
varying vec3 vNormal;
varying vec3 vColor;
varying float vMat;

void writeColor(vec3 c) {
  gl_FragColor = vec4(c, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

// A thin dark line at the end of each period of coordinate t, faded out
// where the pattern gets finer than a pixel.
float grooves(float t, float width) {
  float f = fract(t);
  float aa = clamp(1.0 - fwidth(t) * 1.5, 0.0, 1.0);
  return 1.0 - aa * (1.0 - smoothstep(0.0, width, f) * smoothstep(0.0, width, 1.0 - f));
}

void main() {
  vec3 N = normalize(vNormal);
  float dist = length(vWorldPos - cameraPosition);
  float m = vMat;
  bool interior = m >= 127.5;
  if (interior) m -= 128.0;
  vec3 albedo = vColor;
  // Horizontal coordinate along the surface (walls: along the wall; roofs: across the slope).
  vec2 th = normalize(vec2(-N.z, N.x) + vec2(1e-5, 0.0));
  float h = dot(vWorldPos.xz, th);
  float y = vWorldPos.y;
  float gloss = 0.0;
  if (m < 0.5) {
    // Plain paint or plaster.
  } else if (m < 1.5) {
    // Clapboard siding: 0.2 m boards.
    albedo *= mix(0.78, 1.0, grooves(y / 0.2, 0.12));
  } else if (m < 2.5) {
    // Brick: 0.08 m courses, 0.25 m bricks in a running bond, light mortar.
    float row = y / 0.08;
    float col = h / 0.25 + 0.5 * mod(floor(row), 2.0);
    float brick = grooves(row, 0.1) * grooves(col, 0.04);
    vec2 id = vec2(floor(col), floor(row));
    albedo *= 0.85 + 0.3 * hash12(id);
    albedo = mix(albedo, vec3(0.42, 0.4, 0.36), 1.0 - brick);
  } else if (m < 3.5) {
    // Shingles: rows every 0.12 m of height, staggered tabs, varied tone.
    float row = y / 0.12;
    float col = h / 0.25 + 0.5 * mod(floor(row), 2.0);
    albedo *= (0.8 + 0.35 * hash12(vec2(floor(col), floor(row)))) * mix(0.7, 1.0, grooves(row, 0.12));
  } else if (m < 4.5) {
    // Ribbed metal: ribs every 0.5 m.
    albedo *= mix(0.72, 1.0, grooves(h / 0.5, 0.08));
    gloss = 0.35;
  } else if (m < 5.5) {
    // Glass: dark, with sky reflection below.
    gloss = 1.0;
  } else if (m < 6.5) {
    // Logs: rounded 0.25 m courses.
    float f = fract(y / 0.25);
    albedo *= 0.62 + 0.45 * sin(f * 3.14159);
  } else {
    // Vertical boards: 0.2 m.
    albedo *= mix(0.72, 1.0, grooves(h / 0.2, 0.1)) * (0.9 + 0.2 * hash12(vec2(floor(h / 0.2), 0.0)));
  }

  float shadow = 1.0;
  #if defined( USE_SHADOWMAP ) && NUM_SUN_LIGHT_SHADOWS > 0
    shadow = getSunShadow(sunShadowMap[0], sunLightShadows[0], 0);
  #endif
  float ndl = max(dot(N, uLightDir), 0.0);
  // Inside, the sky comes in only through the openings.
  float ambient = interior ? 0.28 : 1.0;
  vec3 color = albedo * (uLightColor * ndl * shadow + hemiAmbient(N) * ambient);
  vec3 V = (cameraPosition - vWorldPos) / max(dist, 1e-3);
  if (gloss > 0.0) {
    float fres = pow(1.0 - max(dot(N, V), 0.0), 5.0);
    vec3 R = reflect(-V, N);
    float spec = pow(max(dot(R, uLightDir), 0.0), m > 4.5 ? 400.0 : 40.0);
    float refl = m > 4.5 ? mix(0.06, 0.6, fres) : 0.04 + 0.2 * fres;
    color = mix(color, hemiAmbient(R) * (interior ? 0.3 : 1.0), refl * gloss) + uLightColor * spec * shadow * gloss * (m > 4.5 ? 0.6 : 0.15);
  }
  writeColor(applyFog(color, vWorldPos, dist));
}
