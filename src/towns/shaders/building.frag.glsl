// Town buildings: the world lighting model (sun with shadows, sky and ground
// ambient, height fog) on vertex colours, with procedural surface detail per
// material (see MAT_* in towns/buildingMesh.ts), kept faint for a painted
// look, and a soft gradient darkening towards the ground and corners. Interior surfaces see little of the sky.
// Patterns run along each face's own coordinate (vInfo.y), so they don't
// depend on the floating origin. Prepended: three's common/shadow chunks and
// world.glsl.

varying vec3 vWorldPos;
varying vec3 vNormal;
varying vec3 vColor;
varying float vMat;
varying vec4 vInfo;
varying float vSeed;

void writeColor(vec3 c, float alpha) {
  gl_FragColor = vec4(c, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}

float hash11(float p) {
  p = fract(p * 0.1031);
  p *= p + 33.33;
  p *= p + p;
  return fract(p);
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

// Smooth value noise.
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash12(i), hash12(i + vec2(1.0, 0.0)), f.x), mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), f.x), f.y);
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
  float above = vInfo.x;
  float u = vInfo.y;
  float y = vWorldPos.y;
  // Look bits (lookBits in buildingMesh.ts): pattern seed, decay level.
  float bits = floor(vSeed * 127.0 + 0.5);
  float off = mod(bits, 16.0) * 6.1;
  float decay = mod(floor(bits / 16.0), 4.0);
  float gloss = 0.0;
  bool glass = m > 4.5 && m < 5.5;
  // Painted look: the patterns below are kept only as faint broad hints.
  vec3 base = albedo;
  if (m < 0.5) {
    // Plain paint, plaster, trim.
  } else if (m < 1.5) {
    // Clapboard siding: 0.2 m boards.
    albedo *= mix(0.74, 1.0, grooves(y / 0.2, 0.12));
  } else if (m < 2.5) {
    // Brick: 0.08 m courses, 0.25 m bricks in a running bond, light mortar.
    float row = y / 0.08;
    float col = u / 0.25 + 0.5 * mod(floor(row), 2.0);
    float brick = grooves(row, 0.1) * grooves(col, 0.04);
    albedo *= 0.82 + 0.36 * hash12(vec2(floor(col), floor(row)) + off);
    albedo = mix(albedo, vec3(0.36, 0.34, 0.31), 1.0 - brick);
  } else if (m < 3.5) {
    // Shingles: rows every 0.12 m of height, staggered tabs, varied tone.
    float row = y / 0.12;
    float col = u / 0.25 + 0.5 * mod(floor(row), 2.0);
    albedo *= (0.78 + 0.4 * hash12(vec2(floor(col), floor(row)) + off)) * mix(0.68, 1.0, grooves(row, 0.12));
  } else if (m < 4.5) {
    // Ribbed metal: ribs every 0.5 m.
    albedo *= mix(0.7, 1.0, grooves(u / 0.5, 0.08));
    gloss = 0.3;
  } else if (glass) {
    gloss = 1.0;
  } else if (m < 6.5) {
    // Logs: rounded 0.25 m courses.
    albedo *= 0.62 + 0.45 * sin(fract(y / 0.25) * 3.14159);
  } else {
    // Vertical boards: 0.2 m.
    albedo *= mix(0.7, 1.0, grooves(u / 0.2, 0.1)) * (0.88 + 0.24 * hash11(floor(u / 0.2) + off));
  }

  if (!glass) albedo = mix(base, albedo, 0.22);
  if (glass) {
    // Each pane its own: clean and dark, dusty, or a curtain behind it.
    float r = hash11(vInfo.z * 0.0173 + 1.7);
    albedo = mix(vec3(0.012, 0.016, 0.02), vec3(0.05, 0.052, 0.05), r);
    if (r > 0.78) albedo = mix(albedo, vec3(0.2, 0.16, 0.12) * (0.6 + 0.8 * hash11(r * 31.0)), 0.7);
    gloss = 1.0 - 0.55 * smoothstep(0.4, 0.78, r) * (1.0 - step(0.78, r));
  } else if (!interior) {
    // Painted weathering: darker towards the ground and into the corners,
    // lighter up high.
    float corner = 1.0 - smoothstep(0.0, 0.9, min(vInfo.z, vInfo.w));
    albedo *= mix(0.72, 1.04, smoothstep(0.0, 3.5, above)) * (1.0 - 0.18 * corner);
    // Decay: grime and greyer paint.
    float lum = dot(albedo, vec3(0.3, 0.59, 0.11));
    albedo = mix(albedo, vec3(lum), 0.08 * decay) * (1.0 - 0.06 * decay);
    float wallish = 1.0 - abs(N.y);
    // Ivy up the walls of neglected buildings, from the ground in ragged patches.
    float n1 = vnoise(vec2(u * 0.9 + off, above * 0.9));
    float n2 = vnoise(vec2(u * 3.1 - off, above * 3.1));
    float reach = decay * 0.9 - 0.4;
    float ivy = wallish * step(0.5, wallish) * smoothstep(0.0, 0.25, reach * (0.3 + 1.1 * n1) - above);
    ivy *= smoothstep(0.3, 0.45, n2 * 0.6 + n1 * 0.4);
    vec3 leaf = mix(vec3(0.05, 0.1, 0.035), vec3(0.11, 0.17, 0.05), hash12(floor(vec2(u, above) / 0.14) + off));
    albedo = mix(albedo, leaf, ivy);
  }

  float shadow = 1.0;
  #if defined( USE_SHADOWMAP ) && NUM_SUN_LIGHT_SHADOWS > 0
    shadow = getSunShadow(sunShadowMap[0], sunLightShadows[0], 0);
  #endif
  // Inside, the sky comes in only through the openings; outside, the ground
  // and the corners shade the ambient a little.
  float ambient = interior ? 0.28 : 1.0 - 0.25 * (1.0 - smoothstep(0.0, 1.2, above)) - 0.2 * (1.0 - smoothstep(0.0, 0.5, min(vInfo.z, vInfo.w)));
  vec3 V = (cameraPosition - vWorldPos) / max(dist, 1e-3);
  vec3 color = albedo * (uLightColor * styleSun(dot(N, uLightDir), shadow) + hemiAmbient(N) * ambient * 0.62);
  if (!interior) color += styleRim(N, V) * mix(0.4, 1.0, shadow);
  if (gloss > 0.0) {
    float fres = pow(1.0 - max(dot(N, V), 0.0), 5.0);
    vec3 R = reflect(-V, N);
    float spec = pow(max(dot(R, uLightDir), 0.0), glass ? 400.0 : 40.0);
    float refl = glass ? mix(0.08, 0.7, fres) : 0.04 + 0.2 * fres;
    color = mix(color, hemiAmbient(R) * (interior ? 0.3 : 1.0), refl * gloss) + uLightColor * spec * shadow * gloss * (glass ? 0.7 : 0.15);
  }
  float alpha = 1.0;
  #ifdef GLASS_PASS
    // See-through glass: a faint tint, more mirror-like at grazing angles;
    // curtained panes stay mostly opaque.
    float fresA = pow(1.0 - abs(dot(N, V)), 5.0);
    float rA = hash11(vInfo.z * 0.0173 + 1.7);
    alpha = rA > 0.78 ? 0.85 : mix(0.22, 0.38, smoothstep(0.4, 0.78, rA));
    alpha = mix(alpha, 1.0, fresA * 0.7);
  #endif
  writeColor(applyFog(color, vWorldPos, dist), alpha);
}
