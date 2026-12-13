/**
 * CPU port of the atmosphere model in shaders/atmosphere.glsl, used for the
 * sun colour reaching the ground and the sky's ambient light (both feed the
 * lighting uniforms each frame). Same constants as the GLSL.
 */

const R_EARTH = 6360e3;
const R_ATMO = 6460e3;
const BETA_R = [5.802e-6, 13.558e-6, 33.1e-6];
const H_R = 8000;
const BETA_M_SCA = 3.996e-6;
const BETA_M_EXT = 4.4e-6;
const H_M = 1200;
const BETA_O = [0.65e-6, 1.881e-6, 0.085e-6];
const MIE_G = 0.8;

type V3 = [number, number, number];

function extinctionAt(h: number, out: V3): V3 {
  const r = Math.exp(-h / H_R);
  const m = Math.exp(-h / H_M);
  const o = Math.max(0, 1 - Math.abs(h - 25000) / 15000);
  for (let c = 0; c < 3; c++) out[c] = BETA_R[c] * r + BETA_M_EXT * m + BETA_O[c] * o;
  return out;
}

function raySphereExit(px: number, py: number, pz: number, dx: number, dy: number, dz: number, r: number): number {
  const b = px * dx + py * dy + pz * dz;
  const c = px * px + py * py + pz * pz - r * r;
  const disc = b * b - c;
  if (disc < 0) return -1;
  return -b + Math.sqrt(disc);
}

function rayGround(px: number, py: number, pz: number, dx: number, dy: number, dz: number): number {
  const b = px * dx + py * dy + pz * dz;
  const c = px * px + py * py + pz * pz - R_EARTH * R_EARTH;
  const disc = b * b - c;
  if (disc < 0) return -1;
  const t = -b - Math.sqrt(disc);
  return t > 0 ? t : -1;
}

const ext: V3 = [0, 0, 0];

/** Transmittance from a point (planet-centred) toward the sun. */
function sunTransmittance(px: number, py: number, pz: number, s: V3, out: V3): V3 {
  if (rayGround(px, py, pz, s[0], s[1], s[2]) > 0) {
    out[0] = out[1] = out[2] = 0;
    return out;
  }
  const tMax = raySphereExit(px, py, pz, s[0], s[1], s[2], R_ATMO);
  const N = 6;
  const dt = tMax / N;
  let o0 = 0;
  let o1 = 0;
  let o2 = 0;
  for (let i = 0; i < N; i++) {
    const t = (i + 0.5) * dt;
    const qx = px + s[0] * t;
    const qy = py + s[1] * t;
    const qz = pz + s[2] * t;
    extinctionAt(Math.sqrt(qx * qx + qy * qy + qz * qz) - R_EARTH, ext);
    o0 += ext[0] * dt;
    o1 += ext[1] * dt;
    o2 += ext[2] * dt;
  }
  out[0] = Math.exp(-o0);
  out[1] = Math.exp(-o1);
  out[2] = Math.exp(-o2);
  return out;
}

/** Sun transmittance seen from an altitude (m), for a sun direction. */
export function sunTransmittanceAt(altitude: number, sunDir: V3, out: V3): V3 {
  return sunTransmittance(0, R_EARTH + Math.max(altitude, 2), 0, sunDir, out);
}

const ts: V3 = [0, 0, 0];

/** In-scattered sky radiance (per unit sun irradiance) along a view direction. */
export function skyScatter(altitude: number, d: V3, s: V3, out: V3): V3 {
  const ox = 0;
  const oy = R_EARTH + Math.max(altitude, 2);
  const oz = 0;
  const tAtmo = raySphereExit(ox, oy, oz, d[0], d[1], d[2], R_ATMO);
  const tGround = rayGround(ox, oy, oz, d[0], d[1], d[2]);
  const tMax = tGround > 0 ? tGround : tAtmo;
  const mu = d[0] * s[0] + d[1] * s[1] + d[2] * s[2];
  const pr = (3 / (16 * Math.PI)) * (1 + mu * mu);
  const g2 = MIE_G * MIE_G;
  const pm = ((3 / (8 * Math.PI)) * ((1 - g2) * (1 + mu * mu))) / ((2 + g2) * Math.pow(Math.max(1 + g2 - 2 * MIE_G * mu, 1e-4), 1.5));
  const N = 20;
  const L: V3 = [0, 0, 0];
  const T: V3 = [1, 1, 1];
  let tPrev = 0;
  for (let i = 0; i < N; i++) {
    const f = (i + 1) / N;
    const t = tMax * f * f;
    const dt = t - tPrev;
    const tm = 0.5 * (t + tPrev);
    tPrev = t;
    const px = ox + d[0] * tm;
    const py = oy + d[1] * tm;
    const pz = oz + d[2] * tm;
    const h = Math.sqrt(px * px + py * py + pz * pz) - R_EARTH;
    const r = Math.exp(-h / H_R);
    const m = Math.exp(-h / H_M);
    extinctionAt(h, ext);
    sunTransmittance(px, py, pz, s, ts);
    for (let c = 0; c < 3; c++) {
      const sca = (BETA_R[c] * r * pr + BETA_M_SCA * m * pm) * ts[c];
      const stepT = Math.exp(-ext[c] * dt);
      L[c] += (T[c] * (sca - sca * stepT)) / Math.max(ext[c], 1e-12);
      T[c] *= stepT;
    }
  }
  out[0] = L[0];
  out[1] = L[1];
  out[2] = L[2];
  return out;
}

/**
 * Cosine-weighted sky irradiance on an upward-facing surface, divided by pi
 * (so it can be used directly as an ambient radiance term).
 */
export function skyAmbient(altitude: number, sunDir: V3, out: V3): V3 {
  const rings = [
    { el: 80, n: 1 },
    { el: 55, n: 6 },
    { el: 30, n: 8 },
    { el: 8, n: 8 },
  ];
  const bands = [90, 67, 42, 18, 0];
  const d: V3 = [0, 0, 0];
  const L: V3 = [0, 0, 0];
  out[0] = out[1] = out[2] = 0;
  const sunAz = Math.atan2(sunDir[2], sunDir[0]);
  for (let k = 0; k < rings.length; k++) {
    const { el, n } = rings[k];
    const hi = (bands[k] * Math.PI) / 180;
    const lo = (bands[k + 1] * Math.PI) / 180;
    // Solid angle of the band times the mean cosine, split among its samples.
    const w = (Math.PI * (Math.sin(hi) ** 2 - Math.sin(lo) ** 2)) / n;
    const e = (el * Math.PI) / 180;
    for (let a = 0; a < n; a++) {
      const az = sunAz + (a / n) * Math.PI * 2;
      d[0] = Math.cos(e) * Math.cos(az);
      d[1] = Math.sin(e);
      d[2] = Math.cos(e) * Math.sin(az);
      skyScatter(altitude, d, sunDir, L);
      out[0] += L[0] * w;
      out[1] += L[1] * w;
      out[2] += L[2] * w;
    }
  }
  out[0] /= Math.PI;
  out[1] /= Math.PI;
  out[2] /= Math.PI;
  return out;
}
