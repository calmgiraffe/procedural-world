// Shared by every world material (sky, terrain, water, vegetation): sky
// radiance from the atmosphere LUT, aerial-perspective fog that fades into
// that same sky, water optics, and the light terms. Requires atmosphere.glsl.

uniform sampler2D uSkyLut;
uniform vec3 uSunDir;
uniform vec3 uSunTransmittance;
uniform float uSunIntensity;
uniform vec3 uLightDir;
uniform vec3 uLightColor;
uniform vec3 uSkyAmbient;
uniform vec3 uGroundAmbient;
uniform float uFogDensity;
uniform float uFogFalloff;
uniform vec3 uFogTint;
uniform vec2 uEdgeFade;
uniform float uNight;
uniform float uTime;
uniform float uUnderwater;
uniform float uReflectionPass;

// Water: absorption per meter (red goes first), and the colour the water
// body scatters back. Sea level is y = 0.
const vec3 WATER_ABSORB = vec3(0.30, 0.070, 0.048);
const float WATER_MURK_DISTANCE = 0.05;

vec3 skyRadiance(vec3 dir) {
  return texture2D(uSkyLut, skyLutUv(dir, uSunDir)).rgb * uSunIntensity;
}

// The biome's haze tint: full at the horizon, gone higher up the sky. The
// sky dome uses it too, so fogged terrain still fades into the sky.
vec3 hazeTint(vec3 dir) {
  return mix(uFogTint, vec3(1.0), smoothstep(0.03, 0.45, dir.y));
}

vec3 fogColorFor(vec3 dir) {
  vec3 d = normalize(vec3(dir.x, max(dir.y, 0.015), dir.z));
  return skyRadiance(d) * hazeTint(d) + uNight * vec3(0.0025, 0.004, 0.009);
}

// Light scattered toward the viewer by a deep column of water.
vec3 waterScatter() {
  vec3 light = uSkyAmbient + uLightColor * max(uLightDir.y, 0.0);
  return vec3(0.0065, 0.030, 0.040) * light;
}

// What the world looks like from inside the water: everything fades to this.
vec3 underwaterMurk() {
  return waterScatter() * 1.4;
}

const float HAZE_DISTANCE = 500.0;
const float HAZE_AMOUNT = 0.3;

// Height-attenuated exponential fog, plus a fade to sky before the load radius.
float fogAmount(vec3 worldPos, float dist) {
  float camY = cameraPosition.y;
  float k = uFogFalloff;
  float opticalDepth;
  if (uReflectionPass > 0.5) {
    // The mirrored camera sits at -h; the real light path runs from +h down
    // to the water and back up to the point, so integrate those two legs.
    float h = max(-camY, 0.0);
    float y = max(worldPos.y, 0.0);
    float s = dist / max(h + y, 1e-3);
    opticalDepth = uFogDensity * s / k * ((1.0 - exp(-k * h)) + (1.0 - exp(-k * y)));
  } else {
    float dy = worldPos.y - camY;
    float base = uFogDensity * exp(-k * max(camY, 0.0));
    float line = abs(dy) > 0.01 ? (1.0 - exp(-k * dy)) / (k * dy) : 1.0;
    opticalDepth = base * line * dist;
  }
  // Thick haze flattens distance into painted layers.
  opticalDepth *= 1.9;
  float f = 1.0 - exp(-opticalDepth);
  // Light haze that lowers contrast around 500 m (a figure there blends into
  // the ground) and then levels off at HAZE_AMOUNT, so far hills stay visible.
  float r = dist / HAZE_DISTANCE;
  float haze = HAZE_AMOUNT * (1.0 - exp(-r * r));
  f = 1.0 - (1.0 - f) * (1.0 - haze);
  float edge = smoothstep(uEdgeFade.x, uEdgeFade.y, length(worldPos.xz - cameraPosition.xz));
  return max(f, edge);
}

vec3 applyFog(vec3 color, vec3 worldPos, float dist) {
  if (uUnderwater > 0.5) {
    // Under water: thick blue-green murk instead of the atmosphere.
    return mix(color, underwaterMurk(), 1.0 - exp(-dist * WATER_MURK_DISTANCE));
  }
  vec3 dir = (worldPos - cameraPosition) / max(dist, 1e-3);
  return mix(color, fogColorFor(dir), fogAmount(worldPos, dist));
}

vec3 hemiAmbient(vec3 N) {
  return mix(uGroundAmbient, uSkyAmbient, N.y * 0.5 + 0.5);
}

// --- Illustrative lighting (after Mitchell, Francke & Eng 2007, "Illustrative
// Rendering in Team Fortress 2") ---
// Sun term: half-Lambert squared, so the shadow side never goes
// black, with shadowed texels pushed to the dark end of the same ramp, and a
// warm band where light turns to shadow. Multiply by uLightColor.
vec3 styleSun(float ndlRaw, float shadow) {
  float t = clamp(ndlRaw * 0.5 + 0.5, 0.0, 1.0) * mix(0.42, 1.0, shadow);
  float s = t * t;
  float band = 4.0 * s * (1.0 - s);
  return s * mix(vec3(1.0), vec3(1.25, 0.82, 0.62), 0.45 * band);
}

// Rim light for objects: grazing faces pick up the sky, more so facing up.
vec3 styleRim(vec3 N, vec3 V) {
  float rim = pow(1.0 - max(dot(N, V), 0.0), 4.0);
  // Walls and crowns only: roofs and flat tops seen from above stay their colour.
  float side = 1.0 - smoothstep(0.55, 0.9, abs(N.y));
  return uSkyAmbient * rim * side * 0.9;
}
