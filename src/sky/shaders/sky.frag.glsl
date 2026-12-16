// Sky dome: atmosphere LUT, sun disc, and at night stars and the moon.
// Prepended: atmosphere.glsl and world.glsl.
uniform float uTimeHours;
uniform vec3 uMoonDir;
/** 0 in the water reflection, where the water shader adds its own sun glint. */
uniform float uSunDisc;

varying vec3 vDir;

float hash13(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}

vec3 starField(vec3 dir) {
  // Stars turn slowly around the celestial pole.
  float a = uTimeHours * (2.0 * PI / 24.0);
  float c = cos(a), s = sin(a);
  vec3 d = vec3(dir.x, c * dir.y - s * dir.z, s * dir.y + c * dir.z);
  vec3 p = d * 220.0;
  vec3 cell = floor(p);
  vec3 f = p - cell;
  float h = hash13(cell);
  if (h < 0.965) return vec3(0.0);
  vec3 sp = vec3(hash13(cell + 1.7), hash13(cell + 5.3), hash13(cell + 9.1)) * 0.8 + 0.1;
  float dist = length(f - sp);
  float mag = pow(hash13(cell + 3.3), 6.0);
  float twinkle = 0.75 + 0.25 * sin(uTimeHours * 900.0 * (0.5 + h) + h * 40.0);
  vec3 tint = mix(vec3(0.75, 0.82, 1.0), vec3(1.0, 0.88, 0.72), hash13(cell + 7.7));
  return tint * (0.4 + 6.0 * mag) * twinkle * smoothstep(0.09, 0.0, dist);
}

float vnoise3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(hash13(i), hash13(i + vec3(1, 0, 0)), f.x), mix(hash13(i + vec3(0, 1, 0)), hash13(i + vec3(1, 1, 0)), f.x), f.y),
    mix(mix(hash13(i + vec3(0, 0, 1)), hash13(i + vec3(1, 0, 1)), f.x), mix(hash13(i + vec3(0, 1, 1)), hash13(i + vec3(1, 1, 1)), f.x), f.y),
    f.z);
}

float hash21(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float vnoise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x), mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);
}

const mat2 OCTAVE_ROT = mat2(1.6, 1.2, -1.2, 1.6);

// Fractal noise; `octaves` falls off for distant (low) clouds to avoid shimmer.
float fbm(vec2 p, int octaves) {
  float sum = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 6; i++) {
    if (i >= octaves) break;
    sum += amp * vnoise2(p);
    p = OCTAVE_ROT * p + 3.1;
    amp *= 0.5;
  }
  return sum;
}

float fbm3(vec3 p, int octaves) {
  float sum = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 4; i++) {
    if (i >= octaves) break;
    sum += amp * vnoise3(p);
    p = p * 2.03 + 1.7;
    amp *= 0.5;
  }
  return sum;
}

// Painted tones: light in three soft steps instead of a smooth ramp.
float steps3(float x) {
  float t = clamp(x, 0.0, 1.0) * 2.0;
  return (floor(t) + smoothstep(0.38, 0.62, fract(t))) * 0.5;
}

// The static skybox's clouds. Big cumulus banks stand on the horizon all
// round (billows on a cylinder of azimuth and elevation); a few broad, sparse
// clouds sit overhead (on a flat layer). Fixed in the sky: nothing drifts.
float bankDensity(float a, float e) {
  // Billows about 0.1 rad across, the same horizontally and vertically.
  vec3 p = vec3(cos(a) * 9.0, sin(a) * 9.0, e * 9.0);
  float n = fbm3(p, 4);
  // Banks gather in a few places round the horizon, tallest in their middles.
  float group = smoothstep(0.4, 0.75, fbm3(vec3(cos(a), sin(a), 0.0) * 1.6 + 8.0, 2) * 1.35);
  float height = 0.03 + 0.22 * group;
  return clamp((n + 0.45 * group - 0.62 - (e / height) * 0.3) * 5.0, 0.0, 1.0) * step(0.0, e);
}

float layerDensity(vec2 uv) {
  // Broad blobs from a low-frequency field, edges roughened by finer noise.
  vec2 warp = vec2(vnoise2(uv * 0.4 + 7.3), vnoise2(uv * 0.4 + 1.9)) - 0.5;
  float n = fbm(uv * 0.55 + warp * 0.4, 2) * 0.78 + fbm(uv * 2.6, 3) * 0.22;
  return clamp((n - 0.5) * 6.0, 0.0, 1.0);
}

// Static painted sky, after mid-century illustration: a smooth two-colour
// gradient from the physical horizon colour (which the fog fades into, so the
// seam is invisible) up to the zenith's, a broad glow round the sun, and
// clouds shaded in a few flat, softly stepped tones: warm where the sun
// strikes them, cool blue-grey in their shadow.
vec3 paintedSky(vec3 dir, vec3 horizon) {
  vec3 zenith = skyRadiance(vec3(0.0, 1.0, 0.0)) * 0.9;
  float e = asin(clamp(dir.y, -1.0, 1.0));
  vec3 col = mix(horizon, zenith, smoothstep(0.0, 0.55, pow(max(e, 0.0), 0.7)));
  float cosSun = max(dot(dir, uSunDir), 0.0);
  col += uSunTransmittance * uSunIntensity * (0.012 * pow(cosSun, 8.0) + 0.03 * pow(cosSun, 64.0)) * (1.0 - uNight);
  if (e < -0.01) return col;

  float a = atan(dir.z, dir.x);
  float sunA = atan(uSunDir.z, uSunDir.x);
  // Which way along the horizon the sun is (smooth, so no seam opposite it).
  float side = sin(sunA - a);
  float dens = 0.0;
  float light = 0.0;
  if (e < 0.4) {
    dens = bankDensity(a, e);
    if (dens > 0.001) {
      // Light from the sun's side and from above: how much cloud lies that way.
      float od = bankDensity(a + side * 0.02, e + 0.015) + 0.5 * bankDensity(a + side * 0.045, e + 0.035);
      light = exp(-od * 1.1);
    }
  }
  if (dens < 0.5 && dir.y > 0.05) {
    vec2 uv = dir.xz / (dir.y + 0.08) * 1.2;
    float ld = layerDensity(uv);
    if (ld > 0.001) {
      vec2 toSun = normalize(uSunDir.xz + 1e-4) * 0.12;
      // Seen from below: thin edges bright, thick cores in their own shadow.
      float ll = exp(-(layerDensity(uv + toSun) + ld) * 1.1);
      float w = ld * smoothstep(0.05, 0.2, dir.y) * (1.0 - dens);
      light = mix(light, ll, w / max(dens + w, 1e-3));
      dens = max(dens, w);
    }
  }
  if (dens <= 0.001) return col;

  float tone = steps3(light);
  vec3 sun = uSunTransmittance * uSunIntensity * (1.0 - uNight);
  vec3 shade = mix(zenith, horizon, 0.45) * vec3(0.82, 0.86, 1.0);
  vec3 lit = sun * 0.07 + zenith * 0.25;
  vec3 cloud = mix(shade, lit, tone);
  // A bright rim on thin edges looking towards the sun.
  cloud += sun * 0.04 * pow(cosSun, 8.0) * (1.0 - smoothstep(0.1, 0.5, dens));
  // Lower clouds sit in more haze: at the horizon they melt into it, so the
  // banks have no hard foot where the far sea fades to haze.
  cloud = mix(cloud, horizon, 0.9 * (1.0 - smoothstep(0.0, 0.1, e)));
  cloud = mix(cloud, col, 0.85 * uNight);
  return mix(col, cloud, smoothstep(0.05, 0.3, dens));
}

void main() {
  vec3 dir = normalize(vDir);
  if (uUnderwater > 0.5) {
    // Only reached past the water surface's extent: plain murk.
    gl_FragColor = vec4(underwaterMurk(), 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    return;
  }
  // Below the horizon there is only the fogged edge of the world: use the
  // same horizon colour the fog fades terrain and water into.
  vec3 horizonDir = normalize(vec3(dir.x, max(dir.y, 0.015), dir.z));
  vec3 col = skyRadiance(horizonDir) * hazeTint(horizonDir);
  col = paintedSky(dir, col);

  // Sun disc with limb darkening.
  float cosSun = dot(dir, uSunDir);
  float sunR = 0.0047;
  if (uSunDisc > 0.5 && dir.y > 0.0 && cosSun > cos(sunR * 1.6)) {
    float r = acos(min(cosSun, 1.0)) / sunR;
    float limb = 1.0 - 0.6 * (1.0 - sqrt(max(0.0, 1.0 - min(r, 1.0) * min(r, 1.0))));
    col += uSunTransmittance * uSunIntensity * 60.0 * limb * smoothstep(1.15, 0.95, r);
  }

  // Night: stars, moon, faint sky glow.
  if (uNight > 0.001) {
    float aboveHorizon = smoothstep(-0.02, 0.05, dir.y);
    col += uNight * (starField(dir) * aboveHorizon * 0.06 + vec3(0.002, 0.0035, 0.008) * (1.2 - 0.6 * max(dir.y, 0.0)));
    float cosMoon = dot(dir, uMoonDir);
    float moonR = 0.012;
    float mr = acos(min(cosMoon, 1.0)) / moonR;
    if (mr < 1.2) {
      float n = hash13(floor(dir * 900.0)) * 0.15 + hash13(floor(dir * 300.0)) * 0.2;
      col += uNight * vec3(0.9, 0.92, 1.0) * (0.35 - n * 0.4) * smoothstep(1.05, 0.95, mr) * aboveHorizon;
    }
    col += uNight * vec3(0.06, 0.07, 0.09) * 0.03 * pow(max(cosMoon, 0.0), 300.0) * aboveHorizon;
  }
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
