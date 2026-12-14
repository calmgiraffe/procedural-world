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
