// Single-scattering atmosphere (Rayleigh + Mie + ozone absorption), after
// Hillaire 2020 "A Scalable and Production Ready Sky and Atmosphere
// Rendering Technique". Distances in meters, planet-centred coordinates.

#ifndef PI
#define PI 3.141592653589793
#endif

const float R_EARTH = 6360e3;
const float R_ATMO = 6460e3;
const vec3 BETA_R = vec3(5.802e-6, 13.558e-6, 33.1e-6);
const float H_R = 8000.0;
const float BETA_M_SCA = 3.996e-6;
const float BETA_M_EXT = 4.40e-6;
const float H_M = 1200.0;
const vec3 BETA_O = vec3(0.650e-6, 1.881e-6, 0.085e-6);
const float MIE_G = 0.8;

vec3 atmoDensity(float h) {
  return vec3(exp(-h / H_R), exp(-h / H_M), max(0.0, 1.0 - abs(h - 25000.0) / 15000.0));
}

vec3 atmoExtinction(vec3 d) {
  return BETA_R * d.x + vec3(BETA_M_EXT) * d.y + BETA_O * d.z;
}

// Distance along rd to the far intersection with a sphere of radius r, from inside it.
float raySphereExit(vec3 ro, vec3 rd, float r) {
  float b = dot(ro, rd);
  float c = dot(ro, ro) - r * r;
  float disc = b * b - c;
  if (disc < 0.0) return -1.0;
  return -b + sqrt(disc);
}

// Distance to the first hit of the planet surface, or -1.
float rayGround(vec3 ro, vec3 rd) {
  float b = dot(ro, rd);
  float c = dot(ro, ro) - R_EARTH * R_EARTH;
  float disc = b * b - c;
  if (disc < 0.0) return -1.0;
  float t = -b - sqrt(disc);
  return t > 0.0 ? t : -1.0;
}

vec3 atmoSunTransmittance(vec3 p, vec3 sunDir) {
  if (rayGround(p, sunDir) > 0.0) return vec3(0.0);
  float tMax = raySphereExit(p, sunDir, R_ATMO);
  const int N = 6;
  float dt = tMax / float(N);
  vec3 od = vec3(0.0);
  for (int i = 0; i < N; i++) {
    vec3 q = p + sunDir * ((float(i) + 0.5) * dt);
    od += atmoExtinction(atmoDensity(length(q) - R_EARTH)) * dt;
  }
  return exp(-od);
}

float phaseRayleigh(float mu) {
  return 3.0 / (16.0 * PI) * (1.0 + mu * mu);
}

float phaseMie(float mu) {
  float g = MIE_G;
  float g2 = g * g;
  return 3.0 / (8.0 * PI) * ((1.0 - g2) * (1.0 + mu * mu)) / ((2.0 + g2) * pow(max(1.0 + g2 - 2.0 * g * mu, 1e-4), 1.5));
}

// In-scattered radiance (per unit sun irradiance) along a ray from `ro`.
vec3 atmoScatter(vec3 ro, vec3 rd, vec3 sunDir) {
  float tAtmo = raySphereExit(ro, rd, R_ATMO);
  float tGround = rayGround(ro, rd);
  float tMax = tGround > 0.0 ? tGround : tAtmo;
  float mu = dot(rd, sunDir);
  float pr = phaseRayleigh(mu);
  float pm = phaseMie(mu);
  const int N = 28;
  vec3 L = vec3(0.0);
  vec3 T = vec3(1.0);
  float tPrev = 0.0;
  for (int i = 0; i < N; i++) {
    // Quadratic step distribution: dense near the viewer, where the haze is.
    float f = (float(i) + 1.0) / float(N);
    float t = tMax * f * f;
    float dt = t - tPrev;
    float tm = 0.5 * (t + tPrev);
    tPrev = t;
    vec3 p = ro + rd * tm;
    vec3 d = atmoDensity(length(p) - R_EARTH);
    vec3 ext = atmoExtinction(d);
    vec3 sca = BETA_R * d.x * pr + vec3(BETA_M_SCA) * d.y * pm;
    vec3 S = sca * atmoSunTransmittance(p, sunDir);
    vec3 stepT = exp(-ext * dt);
    L += T * (S - S * stepT) / max(ext, vec3(1e-12));
    T *= stepT;
  }
  return L;
}

// Sky-view LUT parameterisation: u = azimuth from the sun (0..pi), v = elevation
// with a square-root mapping that puts more texels near the horizon.
vec2 skyLutUv(vec3 dir, vec3 sunDir) {
  float lat = asin(clamp(dir.y, -1.0, 1.0));
  float l = sqrt(abs(lat) / (0.5 * PI)) * sign(lat);
  vec2 dh = dir.xz;
  vec2 sh = sunDir.xz;
  float dl = length(dh);
  float sl = length(sh);
  float cosAz = (dl > 1e-5 && sl > 1e-5) ? dot(dh, sh) / (dl * sl) : 1.0;
  float az = acos(clamp(cosAz, -1.0, 1.0));
  return vec2(az / PI, l * 0.5 + 0.5);
}
