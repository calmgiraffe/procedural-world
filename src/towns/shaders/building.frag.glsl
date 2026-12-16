// Town buildings: the world lighting model (sun with shadows, sky and ground
// ambient, height fog) on vertex colours, with procedural surface detail per
// material (see MAT_* in towns/buildingMesh.ts) and weathering per building:
// grime rising from the ground, streaks down the walls, darker corners, sun
// fading, moss and rust on roofs. Interior surfaces see little of the sky.
// Patterns run along each face's own coordinate (vInfo.y), so they don't
// depend on the floating origin. Prepended: three's common/shadow chunks and
// world.glsl.

varying vec3 vWorldPos;
varying vec3 vNormal;
varying vec3 vColor;
varying float vMat;
varying vec4 vInfo;
varying float vSeed;

void writeColor(vec3 c) {
  gl_FragColor = vec4(c, 1.0);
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

float vnoise(float x) {
  float i = floor(x);
  float f = fract(x);
  return mix(hash11(i), hash11(i + 1.0), f * f * (3.0 - 2.0 * f));
}

float vnoise2(vec2 p) {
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
  // Per building: how weathered it is (0.35..1), and an offset for its noise.
  float seed = vSeed * 0.5 + 0.5;
  float weather = 0.5 + 0.5 * hash11(seed * 911.0);
  float off = seed * 97.0;
  float gloss = 0.0;
  bool glass = m > 4.5 && m < 5.5;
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

  if (glass) {
    // Each pane its own: clean and dark, dusty, or a curtain behind it.
    float r = hash11(vInfo.z * 0.0173 + 1.7);
    albedo = mix(vec3(0.012, 0.016, 0.02), vec3(0.05, 0.052, 0.05), r);
    if (r > 0.78) albedo = mix(albedo, vec3(0.2, 0.16, 0.12) * (0.6 + 0.8 * hash11(r * 31.0)), 0.7);
    gloss = 1.0 - 0.55 * smoothstep(0.4, 0.78, r) * (1.0 - step(0.78, r));
  } else if (!interior) {
    float wall = 1.0 - smoothstep(0.35, 0.6, abs(N.y));
    // Grime and splash from the ground up.
    float ground = 1.0 - smoothstep(0.0, 0.9 + 1.1 * weather, above + (vnoise(u * 1.3 + off) - 0.5) * 0.6);
    // Streaks down the walls, strongest under the roof line, fading towards the ground.
    float streak = pow(vnoise(u / 0.42 + off), 2.0) * (0.45 + 0.55 * vnoise(above / 1.7 + u * 0.05 + off));
    streak *= smoothstep(0.4, 2.0, above) * wall;
    // Corners collect dirt and see less sky.
    float corner = 1.0 - smoothstep(0.0, 0.8, min(vInfo.z, vInfo.w));
    float grime = clamp(ground * 0.75 + streak * 0.75 + corner * 0.35, 0.0, 1.0) * weather;
    albedo = mix(albedo, albedo * vec3(0.48, 0.44, 0.38), grime);
    // Large blotches of wear across every surface.
    float blotch = vnoise2(vec2(u, y) / 2.7 + off);
    albedo *= 0.84 + 0.3 * blotch;
    // Moss on shingles, rust on metal, on the roof's lower parts.
    float roof = smoothstep(0.35, 0.6, N.y);
    if (roof > 0.0 && (m > 2.5 && m < 4.5)) {
      float patches = smoothstep(0.45, 0.8, vnoise2(vec2(u, y) / 1.4 + off * 1.3)) * weather * roof;
      vec3 stain = m < 3.5 ? vec3(0.09, 0.11, 0.05) : vec3(0.2, 0.09, 0.04);
      albedo = mix(albedo, stain, patches * 0.6);
      gloss *= 1.0 - patches;
    }
    // Sun-faded towards grey.
    float l = dot(albedo, vec3(0.3, 0.59, 0.11));
    albedo = mix(albedo, vec3(l), 0.18 * weather);
  }

  float shadow = 1.0;
  #if defined( USE_SHADOWMAP ) && NUM_SUN_LIGHT_SHADOWS > 0
    shadow = getSunShadow(sunShadowMap[0], sunLightShadows[0], 0);
  #endif
  float ndl = max(dot(N, uLightDir), 0.0);
  // Inside, the sky comes in only through the openings; outside, the ground
  // and the corners shade the ambient a little.
  float ambient = interior ? 0.28 : 1.0 - 0.25 * (1.0 - smoothstep(0.0, 1.2, above)) - 0.2 * (1.0 - smoothstep(0.0, 0.5, min(vInfo.z, vInfo.w)));
  vec3 color = albedo * (uLightColor * ndl * shadow + hemiAmbient(N) * ambient);
  vec3 V = (cameraPosition - vWorldPos) / max(dist, 1e-3);
  if (gloss > 0.0) {
    float fres = pow(1.0 - max(dot(N, V), 0.0), 5.0);
    vec3 R = reflect(-V, N);
    float spec = pow(max(dot(R, uLightDir), 0.0), glass ? 400.0 : 40.0);
    float refl = glass ? mix(0.08, 0.7, fres) : 0.04 + 0.2 * fres;
    color = mix(color, hemiAmbient(R) * (interior ? 0.3 : 1.0), refl * gloss) + uLightColor * spec * shadow * gloss * (glass ? 0.7 : 0.15);
  }
  writeColor(applyFog(color, vWorldPos, dist));
}
