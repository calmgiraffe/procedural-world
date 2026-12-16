/**
 * Procedural low-poly vegetation models, built once at startup.
 *
 * Every species gets a full-detail model and a simplified one of at most
 * SIMPLE_VERTS vertices; trees also get a distant model of at most
 * DISTANT_VERTS vertices, and TREE_VARIANTS seeded variants of all three
 * (see species.ts). A variant's three levels are built from one plan, so
 * their silhouettes match. The two cheap levels are drawn by vertex pulling
 * (see vegetation.ts), so they are plain triangle lists padded to a fixed
 * size with degenerate triangles.
 *
 * Units are meters at instance scale 1; the origin is the plant's foot.
 * Colours are linear albedo. Per vertex: foliage flag (wrap lighting and
 * instance tint apply to leaves) and wind weight (0 at the foot, 1 at the
 * top of the crown).
 */
import { Rng } from '../core/rng.ts';
import { smoothstep } from '../noise/fbm.ts';
import { SP_BROADLEAF, SP_BUSH, SP_CACTUS, SP_CONIFER, SP_DEAD, SP_JUNGLE, SP_PALM, SP_REEDS, SP_ROCK, SPECIES_COUNT, variantCount } from './species.ts';

export const SIMPLE_VERTS = 48;
export const DISTANT_VERTS = 18;

type V3 = [number, number, number];

export interface ModelData {
  /** 3 floats per vertex. */
  positions: Float32Array;
  /** 3 floats per vertex. */
  normals: Float32Array;
  /** 4 floats per vertex: linear rgb, foliage flag. */
  colors: Float32Array;
  /** 1 float per vertex. */
  wind: Float32Array;
  count: number;
}

/** Models per species and variant: `detail[species][variant]`; see variantCount. */
export interface SpeciesModels {
  detail: ModelData[][];
  simple: ModelData[][];
  /** Null for species without a distant model. */
  distant: (ModelData | null)[][];
}

/** Most vertices of any full-detail model (tests). */
export const MAX_DETAIL_VERTS = 2400;

function sub(a: V3, b: V3): V3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function cross(a: V3, b: V3): V3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function dot(a: V3, b: V3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function norm(a: V3): V3 {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
}

function lerp3(a: V3, b: V3, t: number): V3 {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function scale3(a: V3, s: number): V3 {
  return [a[0] * s, a[1] * s, a[2] * s];
}

interface Vtx {
  p: V3;
  n: V3;
  c: V3;
  w: number;
}

/** Accumulates a non-indexed triangle list. */
class ModelBuilder {
  private readonly p: number[] = [];
  private readonly n: number[] = [];
  private readonly c: number[] = [];
  private readonly w: number[] = [];

  get count(): number {
    return this.w.length;
  }

  /**
   * Adds a triangle facing the side its vertex normals point to (the winding
   * is fixed up from the geometric normal, so callers needn't care).
   */
  tri(a: Vtx, b: Vtx, c: Vtx, foliage: number): void {
    const g = cross(sub(b.p, a.p), sub(c.p, a.p));
    const avg: V3 = [a.n[0] + b.n[0] + c.n[0], a.n[1] + b.n[1] + c.n[1], a.n[2] + b.n[2] + c.n[2]];
    const [v0, v1, v2] = dot(g, avg) >= 0 ? [a, b, c] : [a, c, b];
    for (const v of [v0, v1, v2]) {
      this.p.push(v.p[0], v.p[1], v.p[2]);
      this.n.push(v.n[0], v.n[1], v.n[2]);
      this.c.push(v.c[0], v.c[1], v.c[2], foliage);
      this.w.push(v.w);
    }
  }

  /** Both faces of a thin surface (leaves): two triangles with opposite normals. */
  doubleTri(a: Vtx, b: Vtx, c: Vtx, foliage: number): void {
    this.tri(a, b, c, foliage);
    const flip = (v: Vtx): Vtx => ({ ...v, n: scale3(v.n, -1) });
    this.tri(flip(a), flip(b), flip(c), foliage);
  }

  /** Flat-shaded triangle: the face normal, oriented away from `inside`. */
  flatTri(a: V3, b: V3, c: V3, inside: V3, col: V3, wind: number, foliage: number): void {
    let n = norm(cross(sub(b, a), sub(c, a)));
    const centre: V3 = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
    if (dot(n, sub(centre, inside)) < 0) n = scale3(n, -1);
    this.tri({ p: a, n, c: col, w: wind }, { p: b, n, c: col, w: wind }, { p: c, n, c: col, w: wind }, foliage);
  }

  build(padTo = 0): ModelData {
    if (padTo > 0 && this.count > padTo) throw new Error(`model has ${this.count} vertices, budget ${padTo}`);
    const count = Math.max(this.count, padTo);
    const positions = new Float32Array(count * 3);
    const normals = new Float32Array(count * 3);
    const colors = new Float32Array(count * 4);
    const wind = new Float32Array(count);
    positions.set(this.p);
    normals.set(this.n);
    colors.set(this.c);
    wind.set(this.w);
    // Padding vertices stay at the origin: degenerate triangles draw nothing.
    for (let i = this.count; i < count; i++) normals[i * 3 + 1] = 1;
    return { positions, normals, colors, wind, count };
  }
}

/** Wind weight for a point at height y of a plant `height` tall. */
function windAt(y: number, height: number): number {
  const t = Math.max(0, Math.min(1, y / height));
  return t * t;
}

interface ConeOpts {
  y0: number;
  height: number;
  radius: number;
  sides: number;
  base: V3;
  tip: V3;
  /** Underside colour; omit for no underside. */
  under?: V3;
  /** Random radius / height jitter (fractions). */
  jitter?: number;
  plantHeight: number;
  foliage: number;
  rng: Rng;
  rotation?: number;
}

/** A cone (conifer layer): smooth slanted sides, optional slightly domed underside. */
function cone(b: ModelBuilder, o: ConeOpts): void {
  const j = o.jitter ?? 0;
  const ring: V3[] = [];
  const angles: number[] = [];
  const rot = o.rotation ?? 0;
  for (let i = 0; i < o.sides; i++) {
    const a = rot + (i / o.sides) * Math.PI * 2;
    const r = o.radius * (1 + (o.rng.next() - 0.5) * 2 * j);
    const y = o.y0 + (o.rng.next() - 0.5) * 2 * j * o.height * 0.3;
    ring.push([Math.cos(a) * r, y, Math.sin(a) * r]);
    angles.push(a);
  }
  const apex: V3 = [0, o.y0 + o.height, 0];
  const slantN = (a: number): V3 => norm([Math.cos(a) * o.height, o.radius, Math.sin(a) * o.height]);
  const wa = windAt(apex[1], o.plantHeight);
  for (let i = 0; i < o.sides; i++) {
    const k = (i + 1) % o.sides;
    const p0 = ring[i];
    const p1 = ring[k];
    const a0 = angles[i];
    const a1 = k === 0 ? angles[0] + Math.PI * 2 : angles[k];
    b.tri(
      { p: p0, n: slantN(a0), c: o.base, w: windAt(p0[1], o.plantHeight) },
      { p: p1, n: slantN(a1), c: o.base, w: windAt(p1[1], o.plantHeight) },
      { p: apex, n: slantN((a0 + a1) / 2), c: o.tip, w: wa },
      o.foliage,
    );
    if (o.under) {
      const centre: V3 = [0, o.y0 + o.height * 0.12, 0];
      const down: V3 = [0, -1, 0];
      b.tri(
        { p: p0, n: down, c: o.under, w: windAt(p0[1], o.plantHeight) },
        { p: centre, n: down, c: o.under, w: windAt(centre[1], o.plantHeight) },
        { p: p1, n: down, c: o.under, w: windAt(p1[1], o.plantHeight) },
        o.foliage,
      );
    }
  }
}

interface TubeOpts {
  /** Centre line points, bottom to top. */
  path: V3[];
  radii: number[];
  sides: number;
  colors: V3[];
  plantHeight: number;
  foliage: number;
  /** Alternating radius factor for ribbed surfaces (cactus). */
  rib?: number;
  /** Close the top with a fan to this point (a dome / tip). */
  tip?: V3;
  tipColor?: V3;
}

/** A tube along a path (trunks, branches, cactus arms), smooth normals, open bottom. */
function tube(b: ModelBuilder, o: TubeOpts): void {
  const rings: V3[][] = [];
  const normals: V3[][] = [];
  for (let s = 0; s < o.path.length; s++) {
    const prev = o.path[Math.max(0, s - 1)];
    const next = o.path[Math.min(o.path.length - 1, s + 1)];
    const axis = norm(sub(next, prev));
    // Frame perpendicular to the axis.
    const ref: V3 = Math.abs(axis[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    const u = norm(cross(axis, ref));
    const v = norm(cross(axis, u));
    const ring: V3[] = [];
    const ns: V3[] = [];
    for (let i = 0; i < o.sides; i++) {
      const a = (i / o.sides) * Math.PI * 2;
      const rib = o.rib !== undefined && i % 2 === 1 ? o.rib : 1;
      const r = o.radii[s] * rib;
      const d: V3 = [u[0] * Math.cos(a) + v[0] * Math.sin(a), u[1] * Math.cos(a) + v[1] * Math.sin(a), u[2] * Math.cos(a) + v[2] * Math.sin(a)];
      ring.push([o.path[s][0] + d[0] * r, o.path[s][1] + d[1] * r, o.path[s][2] + d[2] * r]);
      ns.push(d);
    }
    rings.push(ring);
    normals.push(ns);
  }
  for (let s = 0; s + 1 < rings.length; s++) {
    for (let i = 0; i < o.sides; i++) {
      const k = (i + 1) % o.sides;
      const v00: Vtx = { p: rings[s][i], n: normals[s][i], c: o.colors[s], w: windAt(rings[s][i][1], o.plantHeight) };
      const v01: Vtx = { p: rings[s][k], n: normals[s][k], c: o.colors[s], w: windAt(rings[s][k][1], o.plantHeight) };
      const v10: Vtx = { p: rings[s + 1][i], n: normals[s + 1][i], c: o.colors[s + 1], w: windAt(rings[s + 1][i][1], o.plantHeight) };
      const v11: Vtx = { p: rings[s + 1][k], n: normals[s + 1][k], c: o.colors[s + 1], w: windAt(rings[s + 1][k][1], o.plantHeight) };
      b.tri(v00, v01, v11, o.foliage);
      b.tri(v00, v11, v10, o.foliage);
    }
  }
  if (o.tip) {
    const last = rings.length - 1;
    const tipN = norm(sub(o.tip, o.path[last]));
    const tc = o.tipColor ?? o.colors[last];
    for (let i = 0; i < o.sides; i++) {
      const k = (i + 1) % o.sides;
      b.tri(
        { p: rings[last][i], n: norm(lerp3(normals[last][i], tipN, 0.5)), c: o.colors[last], w: windAt(rings[last][i][1], o.plantHeight) },
        { p: rings[last][k], n: norm(lerp3(normals[last][k], tipN, 0.5)), c: o.colors[last], w: windAt(rings[last][k][1], o.plantHeight) },
        { p: o.tip, n: tipN, c: tc, w: windAt(o.tip[1], o.plantHeight) },
        o.foliage,
      );
    }
  }
}

/** Icosphere (detail 0: 20 faces, 1: 80 faces) on the unit sphere. */
function icosphere(detail: number): { verts: V3[]; faces: [number, number, number][] } {
  const t = (1 + Math.sqrt(5)) / 2;
  const verts: V3[] = [
    [-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0],
    [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t],
    [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1],
  ].map((v) => norm(v as V3));
  let faces: [number, number, number][] = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
    [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
    [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];
  for (let d = 0; d < detail; d++) {
    const cache = new Map<string, number>();
    const mid = (a: number, b: number): number => {
      const key = a < b ? `${a},${b}` : `${b},${a}`;
      const hit = cache.get(key);
      if (hit !== undefined) return hit;
      verts.push(norm(lerp3(verts[a], verts[b], 0.5)));
      cache.set(key, verts.length - 1);
      return verts.length - 1;
    };
    const next: [number, number, number][] = [];
    for (const [a, b, c] of faces) {
      const ab = mid(a, b);
      const bc = mid(b, c);
      const ca = mid(c, a);
      next.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    faces = next;
  }
  return { verts, faces };
}

interface BlobOpts {
  centre: V3;
  radii: V3;
  detail: number;
  /** Radial noise amplitude (fraction of the radius). */
  noise: number;
  bottom: V3;
  top: V3;
  plantHeight: number;
  foliage: number;
  flat?: boolean;
  rng: Rng;
  /** Shade and bend normals by the whole crown this lobe is part of. */
  crown?: CrownShade;
  /** Brightness of this lobe (default 1). */
  tone?: number;
}

/**
 * The ellipsoid around a tree's whole crown. Its lobes take part of their
 * normals from it, so the crown lights as one soft volume, and their colour
 * darkens towards its inside (baked ambient occlusion).
 */
interface CrownShade {
  centre: V3;
  radii: V3;
  /** How far lobe normals bend towards the crown's (0..1). */
  normalBlend: number;
}

/** Normalised ellipsoid radius of p in a crown (1 on its surface). */
function crownDepth(c: CrownShade, p: V3): number {
  return Math.hypot((p[0] - c.centre[0]) / c.radii[0], (p[1] - c.centre[1]) / c.radii[1], (p[2] - c.centre[2]) / c.radii[2]);
}

/** Outward normal of a crown's ellipsoid at p. */
function crownNormal(c: CrownShade, p: V3): V3 {
  return norm([
    (p[0] - c.centre[0]) / (c.radii[0] * c.radii[0]),
    (p[1] - c.centre[1]) / (c.radii[1] * c.radii[1]),
    (p[2] - c.centre[2]) / (c.radii[2] * c.radii[2]),
  ]);
}

/** A lumpy ellipsoid (crowns, bushes, rocks). */
function blob(b: ModelBuilder, o: BlobOpts): void {
  const { verts, faces } = icosphere(o.detail);
  const pts: V3[] = verts.map((v) => {
    const k = 1 + (o.rng.next() - 0.5) * 2 * o.noise;
    return [o.centre[0] + v[0] * o.radii[0] * k, o.centre[1] + v[1] * o.radii[1] * k, o.centre[2] + v[2] * o.radii[2] * k];
  });
  const tone = o.tone ?? 1;
  const shade = verts.map(() => tone * (1 + (o.rng.next() - 0.5) * 0.18));
  const crown = o.crown;
  const colOf = (i: number): V3 => {
    if (crown) {
      // Light at the crown's outer surface and top, dark deep inside and below.
      const p = pts[i];
      const t = Math.max(0, Math.min(1, (p[1] - crown.centre[1] + crown.radii[1]) / (2 * crown.radii[1])));
      const ao = 0.5 + 0.5 * smoothstep(0.35, 1.05, crownDepth(crown, p));
      return scale3(lerp3(o.bottom, o.top, t), shade[i] * ao);
    }
    const t = Math.max(0, Math.min(1, (verts[i][1] + 1) / 2));
    return scale3(lerp3(o.bottom, o.top, t), shade[i]);
  };
  if (o.flat) {
    for (const [a, c, d] of faces) {
      const ca = colOf(a);
      const cc = colOf(c);
      const cd = colOf(d);
      const col: V3 = [(ca[0] + cc[0] + cd[0]) / 3, (ca[1] + cc[1] + cd[1]) / 3, (ca[2] + cc[2] + cd[2]) / 3];
      b.flatTri(pts[a], pts[c], pts[d], o.centre, col, windAt(o.centre[1], o.plantHeight), o.foliage);
    }
    return;
  }
  // Smooth normals: area-weighted face normals averaged per vertex, bent
  // toward the radial direction for a soft, round look.
  const acc: V3[] = pts.map(() => [0, 0, 0]);
  for (const [a, c, d] of faces) {
    const fn = cross(sub(pts[c], pts[a]), sub(pts[d], pts[a]));
    const out = dot(fn, sub(pts[a], o.centre)) >= 0 ? fn : scale3(fn, -1);
    for (const i of [a, c, d]) {
      acc[i][0] += out[0];
      acc[i][1] += out[1];
      acc[i][2] += out[2];
    }
  }
  const ns = acc.map((n, i) => {
    const own = norm(lerp3(norm(n), verts[i], 0.5));
    return crown ? norm(lerp3(own, crownNormal(crown, pts[i]), crown.normalBlend)) : own;
  });
  for (const [a, c, d] of faces) {
    const v = (i: number): Vtx => ({ p: pts[i], n: ns[i], c: colOf(i), w: windAt(pts[i][1], o.plantHeight) });
    b.tri(v(a), v(c), v(d), o.foliage);
  }
}

// --- palette (linear albedo) ---
const BARK: V3 = [0.105, 0.08, 0.058];
const BARK_DARK: V3 = [0.06, 0.045, 0.032];
const NEEDLES: V3 = [0.03, 0.068, 0.03];
const NEEDLES_TIP: V3 = [0.055, 0.112, 0.042];
const NEEDLES_UNDER: V3 = [0.022, 0.046, 0.022];
const LEAVES_DARK: V3 = [0.04, 0.068, 0.028];
const LEAVES: V3 = [0.08, 0.13, 0.05];
const PALM_TRUNK: V3 = [0.14, 0.105, 0.07];
const PALM_TRUNK_DARK: V3 = [0.085, 0.06, 0.04];
const FROND: V3 = [0.06, 0.12, 0.03];
const FROND_TIP: V3 = [0.09, 0.14, 0.04];
const CACTUS: V3 = [0.07, 0.12, 0.05];
const CACTUS_TOP: V3 = [0.1, 0.15, 0.065];
const BUSH_DARK: V3 = [0.04, 0.065, 0.028];
const BUSH: V3 = [0.075, 0.115, 0.045];
const ROCK_DARK: V3 = [0.13, 0.125, 0.115];
const ROCK: V3 = [0.24, 0.23, 0.215];
const JUNGLE_BARK: V3 = [0.13, 0.115, 0.085];
const JUNGLE_BARK_DARK: V3 = [0.07, 0.06, 0.045];
const JUNGLE_LEAVES_DARK: V3 = [0.025, 0.055, 0.024];
const JUNGLE_LEAVES: V3 = [0.055, 0.115, 0.042];
const DEAD_WOOD: V3 = [0.12, 0.105, 0.09];
const DEAD_WOOD_DARK: V3 = [0.075, 0.065, 0.055];
const REED: V3 = [0.035, 0.075, 0.022];
const REED_TIP: V3 = [0.1, 0.13, 0.045];
const CATTAIL: V3 = [0.09, 0.05, 0.025];

const CONIFER_H = 12;
const BROADLEAF_H = 10.5;
const PALM_H = 9;
const CACTUS_H = 4.6;
const JUNGLE_H = 20;
const DEAD_H = 7.5;
const REEDS_H = 2.2;

// --- conifer: a straight trunk under 6-8 ragged, drooping tiers ---

interface ConiferTier {
  /** Height of the tier's outer ring before it droops. */
  y0: number;
  height: number;
  radius: number;
  droop: number;
  rotation: number;
  /** Baked shading: lower tiers sit in the shade of the ones above. */
  ao: number;
}

interface ConiferPlan {
  tiers: ConiferTier[];
  /** Tip of the tree. */
  top: number;
  /** Lowest foliage (the bottom tier's drooped edge). */
  bottom: number;
}

function planConifer(rng: Rng): ConiferPlan {
  const n = 6 + Math.min(2, Math.floor(rng.next() * 3));
  const base = 1.3 + 0.9 * rng.next();
  const top = 11.2 + 1.6 * rng.next();
  const tiers: ConiferTier[] = [];
  for (let k = 0; k < n; k++) {
    const t = k / (n - 1);
    tiers.push({
      y0: base + (top - 2.6 - base) * t,
      height: 3.3 - 1.2 * t,
      radius: (2.8 - 2.0 * Math.pow(t, 0.85)) * (0.9 + 0.2 * rng.next()),
      droop: (0.35 + 0.4 * rng.next()) * (1 - 0.6 * t),
      rotation: rng.next() * Math.PI * 2,
      ao: 0.62 + 0.38 * t,
    });
  }
  return { tiers, top, bottom: tiers[0].y0 - tiers[0].droop };
}

/**
 * One conifer tier: from its apex down through a middle ring to a ragged,
 * drooping outer edge, closed by an underside that slopes up to the trunk.
 * 4 triangles per side.
 */
function coniferTier(b: ModelBuilder, tier: ConiferTier, sides: number, rng: Rng): void {
  const { y0, height: h, radius: r, ao } = tier;
  const apex: V3 = [0, y0 + h, 0];
  const yMid = y0 + h * 0.45;
  const under: V3 = [0, y0 + h * 0.28, 0];
  const mid: V3[] = [];
  const outer: V3[] = [];
  const dirs: V3[] = [];
  for (let i = 0; i < sides; i++) {
    const a = tier.rotation + (i / sides) * Math.PI * 2;
    const d: V3 = [Math.cos(a), 0, Math.sin(a)];
    const rm = r * 0.5 * (0.92 + 0.16 * rng.next());
    const ro = r * (i % 2 === 0 ? 1.1 : 0.8) * (0.85 + 0.3 * rng.next());
    const yo = y0 - tier.droop * (i % 2 === 0 ? 1.2 + 0.6 * rng.next() : 0.4 + 0.4 * rng.next());
    mid.push([d[0] * rm, yMid, d[2] * rm]);
    outer.push([d[0] * ro, yo, d[2] * ro]);
    dirs.push(d);
  }
  // Profile normals in (radial, up): the upper slope and the drooping lower slope.
  const profile = (run: number, drop: number, d: V3): V3 => norm([d[0] * drop, run, d[2] * drop]);
  const tip = scale3(NEEDLES_TIP, ao);
  const midCol = scale3(lerp3(NEEDLES, NEEDLES_TIP, 0.35), ao);
  const underCol = scale3(lerp3(NEEDLES_UNDER, NEEDLES, 0.7), ao);
  const ph = CONIFER_H;
  for (let i = 0; i < sides; i++) {
    const k = (i + 1) % sides;
    const nUp = (j: number): V3 => profile(r * 0.5, h * 0.55, dirs[j]);
    const nLow = (j: number): V3 => profile(r * 0.5, yMid - outer[j][1], dirs[j]);
    const nMid = (j: number): V3 => norm(lerp3(nUp(j), nLow(j), 0.5));
    // Branch tips catch the light: the edge is a little lighter, with some jitter.
    const edge = (j: number): V3 => scale3(lerp3(NEEDLES, NEEDLES_TIP, 0.6), ao * (0.92 + 0.16 * ((j * 7) % 5) / 4));
    const vMid = (j: number): Vtx => ({ p: mid[j], n: nMid(j), c: midCol, w: windAt(mid[j][1], ph) });
    const vOut = (j: number): Vtx => ({ p: outer[j], n: norm(lerp3(nLow(j), dirs[j], 0.2)), c: edge(j), w: windAt(outer[j][1], ph) });
    const apexN = norm(lerp3(nUp(i), [0, 1, 0], 0.5));
    b.tri({ p: apex, n: apexN, c: tip, w: windAt(apex[1], ph) }, vMid(i), vMid(k), 1);
    b.tri(vMid(i), vOut(i), vOut(k), 1);
    b.tri(vMid(i), vOut(k), vMid(k), 1);
    // Underside: facing down and out, so the sky and the light through the needles still reach it.
    const uN = (j: number): V3 => norm(lerp3([0, -1, 0], dirs[j], 0.45));
    b.tri(
      { p: outer[i], n: uN(i), c: underCol, w: windAt(outer[i][1], ph) },
      { p: outer[k], n: uN(k), c: underCol, w: windAt(outer[k][1], ph) },
      { p: under, n: [0, -1, 0], c: underCol, w: windAt(under[1], ph) },
      1,
    );
  }
}

function coniferDetail(plan: ConiferPlan, rng: Rng): ModelData {
  const b = new ModelBuilder();
  tube(b, {
    path: [[0, -0.6, 0], [0, 0.4, 0], [0, plan.top * 0.45, 0], [0, plan.top * 0.8, 0]],
    radii: [0.4, 0.3, 0.2, 0.08],
    sides: 6,
    colors: [BARK_DARK, BARK, BARK, BARK],
    plantHeight: CONIFER_H,
    foliage: 0,
  });
  for (const tier of plan.tiers) coniferTier(b, tier, 10, rng);
  // The leader: a thin spike above the top tier.
  const last = plan.tiers[plan.tiers.length - 1];
  cone(b, { y0: last.y0 + last.height * 0.6, height: plan.top - last.y0 - last.height * 0.6, radius: 0.32, sides: 5, base: NEEDLES, tip: NEEDLES_TIP, plantHeight: CONIFER_H, foliage: 1, rng });
  return b.build();
}

/** Radius of a conifer plan's tiers at fraction t (0 bottom, 1 top) of its tier list. */
function tierRadius(plan: ConiferPlan, t: number): number {
  const f = t * (plan.tiers.length - 1);
  const i = Math.min(Math.floor(f), plan.tiers.length - 2);
  const u = f - i;
  return plan.tiers[i].radius * (1 - u) + plan.tiers[i + 1].radius * u;
}

function coniferSimple(plan: ConiferPlan, rng: Rng): ModelData {
  const b = new ModelBuilder();
  const span = plan.top - plan.bottom;
  const cones: [number, number, number][] = [
    [plan.bottom, span * 0.5, tierRadius(plan, 0) * 1.0],
    [plan.bottom + span * 0.3, span * 0.45, tierRadius(plan, 0.42)],
    [plan.bottom + span * 0.58, span * 0.42, tierRadius(plan, 0.75)],
  ];
  cones.forEach(([y0, height, radius], k) => {
    const base = scale3(lerp3(NEEDLES, NEEDLES_TIP, 0.3), 0.75 + 0.1 * k);
    cone(b, { y0, height, radius, sides: 5, base, tip: scale3(NEEDLES_TIP, 0.95), plantHeight: CONIFER_H, foliage: 1, rng, rotation: k * 0.6 });
  });
  return b.build(SIMPLE_VERTS);
}

function coniferDistant(plan: ConiferPlan, rng: Rng): ModelData {
  const b = new ModelBuilder();
  const y0 = plan.bottom + 0.2;
  cone(b, { y0, height: plan.top - y0, radius: tierRadius(plan, 0) * 0.9, sides: 4, base: scale3(NEEDLES, 0.9), tip: NEEDLES_TIP, plantHeight: CONIFER_H, foliage: 1, rng });
  return b.build(DISTANT_VERTS);
}

// --- broadleaf: a leaning trunk, 3-4 limbs, a crown of overlapping lobes ---

interface Lobe {
  centre: V3;
  radii: V3;
  /** Icosphere detail: 1 for the big lobes, 0 for the small ones. */
  detail: number;
  tone: number;
}

interface BroadleafPlan {
  trunk: V3[];
  trunkRadii: number[];
  /** Each limb: base, bend, end (inside its lobe). */
  limbs: V3[][];
  lobes: Lobe[];
  crown: CrownShade;
  /** Foliage bounds. */
  min: V3;
  max: V3;
}

function planBroadleaf(rng: Rng): BroadleafPlan {
  const leanAngle = rng.next() * Math.PI * 2;
  const lean = 0.04 + 0.08 * rng.next();
  const lx = Math.cos(leanAngle) * lean;
  const lz = Math.sin(leanAngle) * lean;
  const at = (y: number): V3 => [lx * y, y, lz * y];
  const split = 2.3 + 1.1 * rng.next();
  const bend = at(split * 0.6);
  bend[0] += (rng.next() - 0.5) * 0.12;
  bend[2] += (rng.next() - 0.5) * 0.12;
  const cy = split + 3.8 + 0.8 * rng.next();
  // The leader runs on up into the middle of the crown, so its end stays hidden.
  const trunk: V3[] = [[0, -0.6, 0], at(0.5), bend, at(split), at(cy)];
  // Stylised: a stout trunk that holds up the crown's mass.
  const trunkRadii = [0.66, 0.5, 0.42, 0.36, 0.1];

  const rx = 3.3 + 0.7 * rng.next();
  const crown: CrownShade = {
    centre: at(cy),
    radii: [rx, 2.9 + 0.6 * rng.next(), rx * (0.85 + 0.3 * rng.next())],
    // Lobes light mostly as one round volume: a few big painted puffs.
    normalBlend: 0.72,
  };
  const c = crown.centre;
  const R = crown.radii;
  const limbs: V3[][] = [];
  const lobes: Lobe[] = [];
  const tone = (): number => 0.9 + 0.2 * rng.next();
  const n = rng.next() < 0.5 ? 3 : 4;
  const a0 = rng.next() * Math.PI * 2;
  for (let k = 0; k < n; k++) {
    const a = a0 + (k / n) * Math.PI * 2 + (rng.next() - 0.5) * 0.7;
    const d: V3 = [Math.cos(a), 0, Math.sin(a)];
    const reach = 0.5 + 0.2 * rng.next();
    const base = at(split - 0.3 + 0.6 * rng.next());
    const end: V3 = [c[0] + d[0] * R[0] * reach, cy + (rng.next() - 0.55) * R[1] * 0.7, c[2] + d[2] * R[2] * reach];
    const mid: V3 = [base[0] + (end[0] - base[0]) * 0.45, base[1] + (end[1] - base[1]) * 0.65, base[2] + (end[2] - base[2]) * 0.45];
    limbs.push([base, mid, end]);
    const big = 1.9 + 0.5 * rng.next();
    lobes.push({ centre: [end[0], end[1] + 0.3, end[2]], radii: [big, big * 0.88, big], detail: 1, tone: tone() });
    // A smaller lobe beside it, along the crown's edge.
    const side = rng.next() < 0.5 ? -1 : 1;
    const off = (1.0 + 0.5 * rng.next()) * side;
    const small = 1.0 + 0.4 * rng.next();
    lobes.push({
      centre: [end[0] - d[2] * off, end[1] - 0.4 + 0.8 * rng.next(), end[2] + d[0] * off],
      radii: [small, small * 0.8, small],
      detail: 0,
      tone: tone(),
    });
  }
  const topR = R[0] * 0.66;
  lobes.push({ centre: [c[0] + (rng.next() - 0.5) * 0.6, cy + R[1] * 0.5, c[2] + (rng.next() - 0.5) * 0.6], radii: [topR, topR * 0.88, topR], detail: 1, tone: tone() });
  const fillers = 2 + (rng.next() < 0.5 ? 1 : 0);
  for (let k = 0; k < fillers; k++) {
    const a = rng.next() * Math.PI * 2;
    const e = -0.2 + 0.8 * rng.next();
    const r = 1.1 + 0.5 * rng.next();
    lobes.push({
      centre: [c[0] + Math.cos(a) * Math.cos(e) * R[0] * 0.55, cy + Math.sin(e) * R[1] * 0.55, c[2] + Math.sin(a) * Math.cos(e) * R[2] * 0.55],
      radii: [r, r * 0.8, r],
      detail: 0,
      tone: tone(),
    });
  }
  const min: V3 = [Infinity, Infinity, Infinity];
  const max: V3 = [-Infinity, -Infinity, -Infinity];
  for (const l of lobes) {
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i], l.centre[i] - l.radii[i]);
      max[i] = Math.max(max[i], l.centre[i] + l.radii[i]);
    }
  }
  return { trunk, trunkRadii, limbs, lobes, crown, min, max };
}

function broadleafDetail(plan: BroadleafPlan, rng: Rng): ModelData {
  const b = new ModelBuilder();
  tube(b, { path: plan.trunk, radii: plan.trunkRadii, sides: 6, colors: [BARK_DARK, BARK, BARK, BARK, BARK], plantHeight: BROADLEAF_H, foliage: 0 });
  for (const limb of plan.limbs) {
    tube(b, { path: limb, radii: [0.24, 0.15, 0.07], sides: 4, colors: [BARK, BARK, BARK], plantHeight: BROADLEAF_H, foliage: 0 });
  }
  for (const l of plan.lobes) {
    blob(b, { centre: l.centre, radii: l.radii, detail: l.detail, noise: 0.06, bottom: LEAVES_DARK, top: LEAVES, plantHeight: BROADLEAF_H, foliage: 1, rng, crown: plan.crown, tone: l.tone });
  }
  return b.build();
}

function broadleafSimple(plan: BroadleafPlan): ModelData {
  const b = new ModelBuilder();
  const cx = (plan.min[0] + plan.max[0]) / 2;
  const cz = (plan.min[2] + plan.max[2]) / 2;
  const r = ((plan.max[0] - plan.min[0]) + (plan.max[2] - plan.min[2])) / 4;
  const y0 = plan.min[1];
  const y1 = plan.max[1];
  const h = y1 - y0;
  crown(b, y0 + h * 0.28, r * 1.0, y0 + h * 0.66, r * 0.95, y0 + h * 0.08, y1, 3, scale3(LEAVES_DARK, 0.85), scale3(LEAVES, 0.92), BROADLEAF_H, cx, cz);
  trunkCard(b, -0.4, y0 + h * 0.25, 0.5, 0.3, BARK, BROADLEAF_H);
  return b.build(SIMPLE_VERTS);
}

function broadleafDistant(plan: BroadleafPlan): ModelData {
  const b = new ModelBuilder();
  const cx = (plan.min[0] + plan.max[0]) / 2;
  const cz = (plan.min[2] + plan.max[2]) / 2;
  const r = ((plan.max[0] - plan.min[0]) + (plan.max[2] - plan.min[2])) / 4;
  const h = plan.max[1] - plan.min[1];
  bipyramid(b, [cx, plan.min[1] + h * 0.42, cz], r * 1.1, h * 0.58, h * 0.42, 3, scale3(LEAVES_DARK, 0.85), scale3(LEAVES, 0.92), BROADLEAF_H, 1);
  return b.build(DISTANT_VERTS);
}

/** A double cone around a ring (a cheap crown): `sides` faces up, `sides` down. */
function bipyramid(b: ModelBuilder, centre: V3, r: number, up: number, down: number, sides: number, bottom: V3, top: V3, plantHeight: number, foliage: number, rot = 0): void {
  const ring: V3[] = [];
  for (let i = 0; i < sides; i++) {
    const a = rot + (i / sides) * Math.PI * 2;
    ring.push([centre[0] + Math.cos(a) * r, centre[1], centre[2] + Math.sin(a) * r]);
  }
  const apexUp: V3 = [centre[0], centre[1] + up, centre[2]];
  const apexDown: V3 = [centre[0], centre[1] - down, centre[2]];
  const mid = lerp3(bottom, top, 0.6);
  for (let i = 0; i < sides; i++) {
    const p0 = ring[i];
    const p1 = ring[(i + 1) % sides];
    const n0 = norm(sub(p0, centre));
    const n1 = norm(sub(p1, centre));
    const nm = norm(lerp3(n0, n1, 0.5));
    b.tri(
      { p: p0, n: norm(lerp3(n0, [0, 1, 0], 0.3)), c: mid, w: windAt(p0[1], plantHeight) },
      { p: p1, n: norm(lerp3(n1, [0, 1, 0], 0.3)), c: mid, w: windAt(p1[1], plantHeight) },
      { p: apexUp, n: norm(lerp3(nm, [0, 1, 0], 0.6)), c: top, w: windAt(apexUp[1], plantHeight) },
      foliage,
    );
    b.tri(
      { p: p0, n: norm(lerp3(n0, [0, -1, 0], 0.3)), c: mid, w: windAt(p0[1], plantHeight) },
      { p: p1, n: norm(lerp3(n1, [0, -1, 0], 0.3)), c: mid, w: windAt(p1[1], plantHeight) },
      { p: apexDown, n: norm(lerp3(nm, [0, -1, 0], 0.6)), c: bottom, w: windAt(apexDown[1], plantHeight) },
      foliage,
    );
  }
}

/**
 * A rounded crown for few triangles: two staggered rings between a bottom
 * and a top apex (4 * sides triangles), with spherical normals.
 */
function crown(b: ModelBuilder, y0: number, r0: number, y1: number, r1: number, yBottom: number, yTop: number, sides: number, bottom: V3, top: V3, plantHeight: number, cx = 0, cz = 0): void {
  const centre: V3 = [cx, (y0 + y1) / 2, cz];
  const ring0: V3[] = [];
  const ring1: V3[] = [];
  for (let i = 0; i < sides; i++) {
    const a0 = (i / sides) * Math.PI * 2;
    const a1 = ((i + 0.5) / sides) * Math.PI * 2;
    ring0.push([cx + Math.cos(a0) * r0, y0, cz + Math.sin(a0) * r0]);
    ring1.push([cx + Math.cos(a1) * r1, y1, cz + Math.sin(a1) * r1]);
  }
  const apexB: V3 = [cx, yBottom, cz];
  const apexT: V3 = [cx, yTop, cz];
  const span = Math.max(yTop - yBottom, 1e-3);
  const v = (p: V3): Vtx => ({
    p,
    n: norm(sub(p, centre)),
    c: lerp3(bottom, top, Math.max(0, Math.min(1, (p[1] - yBottom) / span))),
    w: windAt(p[1], plantHeight),
  });
  for (let i = 0; i < sides; i++) {
    const k = (i + 1) % sides;
    b.tri(v(ring0[i]), v(ring0[k]), v(apexB), 1);
    b.tri(v(ring0[i]), v(ring0[k]), v(ring1[i]), 1);
    b.tri(v(ring1[i]), v(ring0[k]), v(ring1[k]), 1);
    b.tri(v(ring1[i]), v(ring1[k]), v(apexT), 1);
  }
}

/** A tapered vertical quad facing both ways (4 triangles): a far-away trunk. */
function trunkCard(b: ModelBuilder, y0: number, y1: number, w0: number, w1: number, col: V3, plantHeight: number): void {
  for (const s of [1, -1]) {
    const n: V3 = [0, 0, s];
    const a: Vtx = { p: [-w0, y0, 0], n, c: col, w: 0 };
    const bb: Vtx = { p: [w0, y0, 0], n, c: col, w: 0 };
    const c: Vtx = { p: [w1, y1, 0], n, c: col, w: windAt(y1, plantHeight) };
    const d: Vtx = { p: [-w1, y1, 0], n, c: col, w: windAt(y1, plantHeight) };
    b.tri(a, bb, c, 0);
    b.tri(a, c, d, 0);
  }
}

function palmPath(segments: number): V3[] {
  const path: V3[] = [];
  for (let s = 0; s <= segments; s++) {
    const t = s / segments;
    path.push([1.3 * t * t, -0.5 + (PALM_H - 0.4) * t, 0]);
  }
  return path;
}

function palmDetail(rng: Rng): ModelData {
  const b = new ModelBuilder();
  const segs = 6;
  const path = palmPath(segs);
  tube(b, {
    path,
    radii: path.map((_, s) => 0.27 - 0.1 * (s / segs)),
    sides: 6,
    colors: path.map((_, s) => (s % 2 === 0 ? PALM_TRUNK_DARK : PALM_TRUNK)),
    plantHeight: PALM_H,
    foliage: 0,
  });
  const top = path[segs];
  const fronds = 8;
  for (let f = 0; f < fronds; f++) {
    const a = (f / fronds) * Math.PI * 2 + rng.next() * 0.3;
    const dir: V3 = [Math.cos(a), 0, Math.sin(a)];
    const side: V3 = [-dir[2], 0, dir[0]];
    const len = 3.6 + rng.next() * 0.8;
    const lift = 0.9 + rng.next() * 0.5;
    const segsF = 4;
    let prevL: Vtx | null = null;
    let prevR: Vtx | null = null;
    let prevC: Vtx | null = null;
    for (let s = 0; s <= segsF; s++) {
      const t = s / segsF;
      // Arcs up and out, then droops.
      const along = len * t;
      const y = top[1] + lift * Math.sin(t * Math.PI * 0.75) - 2.2 * t * t;
      const c: V3 = [top[0] + dir[0] * along, y, top[2] + dir[2] * along];
      const width = 0.75 * Math.sin(Math.min(1, t * 1.15) * Math.PI) + 0.02;
      // Leaflets fold down along the midrib.
      const l: V3 = [c[0] + side[0] * width, c[1] - width * 0.35, c[2] + side[2] * width];
      const r: V3 = [c[0] - side[0] * width, c[1] - width * 0.35, c[2] - side[2] * width];
      const up = norm([0, 1, 0]);
      const col = lerp3(FROND, FROND_TIP, t);
      const w = windAt(PALM_H, PALM_H) * (0.6 + 0.4 * t);
      const vc: Vtx = { p: c, n: up, c: col, w };
      const vl: Vtx = { p: l, n: norm(lerp3(up, side, 0.35)), c: col, w };
      const vr: Vtx = { p: r, n: norm(lerp3(up, scale3(side, -1), 0.35)), c: col, w };
      if (prevC && prevL && prevR) {
        b.doubleTri(prevC, prevL, vl, 1);
        b.doubleTri(prevC, vl, vc, 1);
        b.doubleTri(prevC, vc, vr, 1);
        b.doubleTri(prevC, vr, prevR, 1);
      }
      prevC = vc;
      prevL = vl;
      prevR = vr;
    }
  }
  return b.build();
}

function palmSimple(): ModelData {
  const b = new ModelBuilder();
  const path = palmPath(1);
  tube(b, { path, radii: [0.26, 0.18], sides: 3, colors: [PALM_TRUNK_DARK, PALM_TRUNK], plantHeight: PALM_H, foliage: 0 });
  const top = path[1];
  for (let f = 0; f < 5; f++) {
    const a = (f / 5) * Math.PI * 2;
    const dir: V3 = [Math.cos(a), 0, Math.sin(a)];
    const side: V3 = [-dir[2], 0, dir[0]];
    const tip: V3 = [top[0] + dir[0] * 4.0, top[1] - 1.2, top[2] + dir[2] * 4.0];
    const l: V3 = [top[0] + dir[0] * 1.6 + side[0] * 0.9, top[1] + 0.5, top[2] + dir[2] * 1.6 + side[2] * 0.9];
    const r: V3 = [top[0] + dir[0] * 1.6 - side[0] * 0.9, top[1] + 0.5, top[2] + dir[2] * 1.6 - side[2] * 0.9];
    const up: V3 = [0, 1, 0];
    const w = windAt(PALM_H, PALM_H);
    b.doubleTri({ p: l, n: up, c: FROND, w }, { p: r, n: up, c: FROND, w }, { p: tip, n: up, c: FROND_TIP, w }, 1);
  }
  return b.build(SIMPLE_VERTS);
}

function cactusDetail(): ModelData {
  const b = new ModelBuilder();
  const rib = 0.82;
  tube(b, {
    path: [[0, -0.3, 0], [0, 1.6, 0], [0, 3.5, 0], [0, 4.15, 0], [0, 4.45, 0]],
    radii: [0.34, 0.33, 0.31, 0.27, 0.17],
    sides: 10,
    rib,
    colors: [CACTUS, CACTUS, CACTUS, CACTUS_TOP, CACTUS_TOP],
    tip: [0, 4.58, 0],
    tipColor: CACTUS_TOP,
    plantHeight: CACTUS_H,
    foliage: 0,
  });
  // Two arms: out, then up.
  const arms: [number, number, number][] = [
    [1, 1.5, 2.9],
    [-1, 2.2, 3.5],
  ];
  for (const [s, y0, y1] of arms) {
    tube(b, {
      path: [[0, y0, 0], [0.55 * s, y0 + 0.08, 0], [0.75 * s, y0 + 0.35, 0], [0.8 * s, y1, 0]],
      radii: [0.2, 0.2, 0.19, 0.17],
      sides: 8,
      rib,
      colors: [CACTUS, CACTUS, CACTUS, CACTUS_TOP],
      tip: [0.8 * s, y1 + 0.18, 0],
      tipColor: CACTUS_TOP,
      plantHeight: CACTUS_H,
      foliage: 0,
    });
  }
  return b.build();
}

function cactusSimple(): ModelData {
  const b = new ModelBuilder();
  tube(b, { path: [[0, -0.3, 0], [0, 4.2, 0]], radii: [0.36, 0.32], sides: 4, colors: [CACTUS, CACTUS], tip: [0, 4.6, 0], tipColor: CACTUS_TOP, plantHeight: CACTUS_H, foliage: 0 });
  return b.build(SIMPLE_VERTS);
}

function bushDetail(rng: Rng): ModelData {
  const b = new ModelBuilder();
  const parts: [V3, V3][] = [
    [[0, 0.55, 0], [0.85, 0.62, 0.85]],
    [[0.55, 0.4, 0.3], [0.6, 0.45, 0.6]],
    [[-0.45, 0.42, -0.35], [0.62, 0.48, 0.62]],
  ];
  for (const [c, r] of parts) {
    blob(b, { centre: c, radii: r, detail: 0, noise: 0.16, bottom: BUSH_DARK, top: BUSH, plantHeight: 1.2, foliage: 1, rng });
  }
  return b.build();
}

function bushSimple(): ModelData {
  const b = new ModelBuilder();
  bipyramid(b, [0, 0.45, 0], 0.95, 0.75, 0.5, 4, BUSH_DARK, BUSH, 1.2, 1);
  return b.build(SIMPLE_VERTS);
}

function rockDetail(rng: Rng): ModelData {
  const b = new ModelBuilder();
  blob(b, { centre: [0, 0.35, 0], radii: [0.75, 0.55, 0.65], detail: 1, noise: 0.22, bottom: ROCK_DARK, top: ROCK, plantHeight: 1, foliage: 0, flat: true, rng });
  return b.build();
}

/** A flat-shaded hexagonal bipyramid with a jittered girdle. */
function rockSimple(rng: Rng): ModelData {
  const b = new ModelBuilder();
  const centre: V3 = [0, 0.3, 0];
  const ring: V3[] = [];
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    const r = 0.72 * (0.85 + rng.next() * 0.3);
    ring.push([Math.cos(a) * r, 0.32 + (rng.next() - 0.5) * 0.2, Math.sin(a) * r * 0.88]);
  }
  const top: V3 = [0.08, 0.86, -0.05];
  const bottom: V3 = [0, -0.25, 0];
  for (let i = 0; i < 6; i++) {
    const p0 = ring[i];
    const p1 = ring[(i + 1) % 6];
    b.flatTri(p0, p1, top, centre, ROCK, 0, 0);
    b.flatTri(p0, p1, bottom, centre, ROCK_DARK, 0, 0);
  }
  return b.build(SIMPLE_VERTS);
}

// --- jungle tree: tall pale trunk on buttress roots, broad flat crown ---

/** A jungle tree variant: how high its crown sits (m, from the base design) and how wide it is. */
interface JunglePlan {
  lift: number;
  width: number;
  /** Lobe centre offsets (m) and size factors. */
  jitter: [number, number, number, number][];
}

const JUNGLE_LOBES: [V3, V3][] = [
  [[0.3, 16.2, 0.2], [4.6, 1.8, 4.6]],
  [[2.9, 15.2, 1.4], [2.8, 1.4, 2.8]],
  [[-2.6, 15.5, -1.7], [2.9, 1.5, 2.9]],
  [[-1.2, 15.0, 2.6], [2.5, 1.3, 2.5]],
  [[0.8, 17.4, -0.5], [2.6, 1.3, 2.6]],
];

function planJungle(rng: Rng): JunglePlan {
  return {
    lift: (rng.next() - 0.5) * 2.4,
    width: 0.85 + 0.3 * rng.next(),
    jitter: JUNGLE_LOBES.map(() => [(rng.next() - 0.5) * 1.2, (rng.next() - 0.5) * 0.6, (rng.next() - 0.5) * 1.2, 0.88 + 0.24 * rng.next()]),
  };
}

function jungleDetail(plan: JunglePlan, rng: Rng): ModelData {
  const b = new ModelBuilder();
  const L = plan.lift;
  const W = plan.width;
  tube(b, {
    path: [[0, -0.8, 0], [0, 4, 0], [0.15, 9 + L * 0.5, 0.1], [0.3, 14.2 + L, 0.2]],
    radii: [0.5, 0.36, 0.3, 0.22],
    sides: 7,
    colors: [JUNGLE_BARK_DARK, JUNGLE_BARK, JUNGLE_BARK, JUNGLE_BARK],
    plantHeight: JUNGLE_H,
    foliage: 0,
  });
  // Buttress roots: thin flared fins around the foot.
  for (let k = 0; k < 4; k++) {
    const a = (k / 4) * Math.PI * 2 + 0.4;
    const d: V3 = [Math.cos(a), 0, Math.sin(a)];
    const foot: V3 = [d[0] * 1.6, -0.4, d[2] * 1.6];
    const top: V3 = [d[0] * 0.3, 2.6, d[2] * 0.3];
    const root: V3 = [d[0] * 0.3, -0.4, d[2] * 0.3];
    const n: V3 = [-d[2], 0, d[0]];
    const v = (p: V3, nn: V3): Vtx => ({ p, n: nn, c: JUNGLE_BARK_DARK, w: 0 });
    b.tri(v(root, n), v(foot, n), v(top, n), 0);
    const m = scale3(n, -1);
    b.tri(v(root, m), v(foot, m), v(top, m), 0);
  }
  // Limbs out to the crown.
  tube(b, { path: [[0.2, 11.5 + L, 0.1], [2.6 * W, 14.4 + L, 1.2 * W]], radii: [0.17, 0.09], sides: 4, colors: [JUNGLE_BARK, JUNGLE_BARK], plantHeight: JUNGLE_H, foliage: 0 });
  tube(b, { path: [[0.2, 12.2 + L, 0.1], [-2.4 * W, 14.8 + L, -1.6 * W]], radii: [0.16, 0.08], sides: 4, colors: [JUNGLE_BARK, JUNGLE_BARK], plantHeight: JUNGLE_H, foliage: 0 });
  // A wide, flat-topped crown of a few flattened lobes.
  const crownShade: CrownShade = { centre: [0.3, 16 + L, 0.2], radii: [5.6 * W, 2.4, 5.6 * W], normalBlend: 0.5 };
  JUNGLE_LOBES.forEach(([c, r], i) => {
    const [jx, jy, jz, k] = plan.jitter[i];
    blob(b, {
      centre: [c[0] * W + jx, c[1] + L + jy, c[2] * W + jz],
      radii: [r[0] * W * k, r[1] * k, r[2] * W * k],
      detail: 0,
      noise: 0.14,
      bottom: JUNGLE_LEAVES_DARK,
      top: JUNGLE_LEAVES,
      plantHeight: JUNGLE_H,
      foliage: 1,
      rng,
      crown: crownShade,
    });
  });
  return b.build();
}

function jungleSimple(plan: JunglePlan): ModelData {
  const b = new ModelBuilder();
  const L = plan.lift;
  crown(b, 15.3 + L, 5.0 * plan.width, 16.6 + L, 4.4 * plan.width, 14.0 + L, 18.4 + L, 3, scale3(JUNGLE_LEAVES_DARK, 0.9), scale3(JUNGLE_LEAVES, 0.92), JUNGLE_H);
  trunkCard(b, -0.6, 14.4 + L, 0.5, 0.24, JUNGLE_BARK, JUNGLE_H);
  return b.build(SIMPLE_VERTS);
}

function jungleDistant(plan: JunglePlan): ModelData {
  const b = new ModelBuilder();
  bipyramid(b, [0.2, 15.6 + plan.lift, 0.1], 5.2 * plan.width, 2.4, 2.4, 3, scale3(JUNGLE_LEAVES_DARK, 0.9), scale3(JUNGLE_LEAVES, 0.92), JUNGLE_H, 1);
  return b.build(DISTANT_VERTS);
}

// --- dead tree: a bare, weathered trunk with a few broken limbs ---

/** Branches of the dead tree: start height, direction (yaw), rise, length, base radius. */
const DEAD_LIMBS: [number, number, number, number, number][] = [
  [2.6, 0.3, 0.9, 2.6, 0.13],
  [3.6, 2.4, 0.7, 2.2, 0.11],
  [4.6, 4.3, 1.1, 2.0, 0.1],
  [5.2, 1.4, 1.5, 1.6, 0.08],
];

function deadPath(segments: number): V3[] {
  const path: V3[] = [];
  for (let s = 0; s <= segments; s++) {
    const t = s / segments;
    path.push([0.35 * Math.sin(t * 2.2), -0.5 + 7.0 * t, 0.2 * t * t]);
  }
  return path;
}

function deadDetail(): ModelData {
  const b = new ModelBuilder();
  const path = deadPath(4);
  tube(b, {
    path,
    radii: [0.3, 0.24, 0.18, 0.12, 0.05],
    sides: 6,
    colors: [DEAD_WOOD_DARK, DEAD_WOOD, DEAD_WOOD, DEAD_WOOD, DEAD_WOOD],
    plantHeight: DEAD_H,
    foliage: 0,
  });
  for (const [y, yaw, rise, len, r] of DEAD_LIMBS) {
    const base: V3 = [0.35 * Math.sin(((y + 0.5) / 7) * 2.2), y, 0];
    const d: V3 = norm([Math.cos(yaw), rise, Math.sin(yaw)]);
    const mid: V3 = [base[0] + d[0] * len * 0.55, base[1] + d[1] * len * 0.55, base[2] + d[2] * len * 0.55];
    // Limbs kink upward halfway.
    const end: V3 = [mid[0] + d[0] * len * 0.4, mid[1] + d[1] * len * 0.45 + 0.35, mid[2] + d[2] * len * 0.4];
    tube(b, { path: [base, mid, end], radii: [r, r * 0.6, r * 0.2], sides: 4, colors: [DEAD_WOOD, DEAD_WOOD, DEAD_WOOD], plantHeight: DEAD_H, foliage: 0 });
  }
  return b.build();
}

/** A flat strip from p0 to p1, widths w0 / w1 across `side`, facing both ways (4 triangles). */
function strip(b: ModelBuilder, p0: V3, p1: V3, w0: number, w1: number, side: V3, col: V3, plantHeight: number, foliage: number): void {
  const axis = norm(sub(p1, p0));
  const n = norm(cross(axis, side));
  for (const nn of [n, scale3(n, -1)]) {
    const v = (p: V3): Vtx => ({ p, n: nn, c: col, w: windAt(p[1], plantHeight) });
    const a = v([p0[0] - side[0] * w0, p0[1] - side[1] * w0, p0[2] - side[2] * w0]);
    const bb = v([p0[0] + side[0] * w0, p0[1] + side[1] * w0, p0[2] + side[2] * w0]);
    const c = v([p1[0] + side[0] * w1, p1[1] + side[1] * w1, p1[2] + side[2] * w1]);
    const d = v([p1[0] - side[0] * w1, p1[1] - side[1] * w1, p1[2] - side[2] * w1]);
    b.tri(a, bb, c, foliage);
    b.tri(a, c, d, foliage);
  }
}

function deadSimple(): ModelData {
  const b = new ModelBuilder();
  tube(b, { path: [[0, -0.5, 0], [0.3, 6.5, 0.2]], radii: [0.28, 0.06], sides: 3, colors: [DEAD_WOOD_DARK, DEAD_WOOD], plantHeight: DEAD_H, foliage: 0 });
  for (const [y, yaw, rise, len] of [DEAD_LIMBS[0], DEAD_LIMBS[2]]) {
    const d: V3 = norm([Math.cos(yaw), rise, Math.sin(yaw)]);
    const base: V3 = [0.1, y, 0];
    const end: V3 = [base[0] + d[0] * len, base[1] + d[1] * len + 0.3, base[2] + d[2] * len];
    strip(b, base, end, 0.12, 0.03, norm([-d[2], 0, d[0]]), DEAD_WOOD, DEAD_H, 0);
  }
  return b.build(SIMPLE_VERTS);
}

// --- reeds: a clump of tall blades with a few cattail heads ---

function reedsDetail(rng: Rng): ModelData {
  const b = new ModelBuilder();
  const blades = 16;
  for (let k = 0; k < blades; k++) {
    const a = (k / blades) * Math.PI * 2 + rng.next() * 0.4;
    const out = 0.15 + rng.next() * 0.45;
    const foot: V3 = [Math.cos(a) * out, -0.15, Math.sin(a) * out];
    const h = 1.3 + rng.next() * 0.8;
    const lean = 0.25 + rng.next() * 0.35;
    const mid: V3 = [foot[0] + Math.cos(a) * lean * 0.35, foot[1] + h * 0.55, foot[2] + Math.sin(a) * lean * 0.35];
    const tip: V3 = [foot[0] + Math.cos(a) * lean, foot[1] + h, foot[2] + Math.sin(a) * lean];
    const side: V3 = [-Math.sin(a + 0.6), 0, Math.cos(a + 0.6)];
    const n: V3 = norm(cross(sub(tip, foot), side));
    const w0 = 0.035;
    const w1 = 0.025;
    const col0 = REED;
    const col1 = lerp3(REED, REED_TIP, 0.55);
    for (const nn of [n, scale3(n, -1)]) {
      const v = (p: V3, c: V3): Vtx => ({ p, n: nn, c, w: windAt(p[1], REEDS_H) });
      const f0 = v([foot[0] - side[0] * w0, foot[1], foot[2] - side[2] * w0], col0);
      const f1 = v([foot[0] + side[0] * w0, foot[1], foot[2] + side[2] * w0], col0);
      const m0 = v([mid[0] - side[0] * w1, mid[1], mid[2] - side[2] * w1], col1);
      const m1 = v([mid[0] + side[0] * w1, mid[1], mid[2] + side[2] * w1], col1);
      const t = v(tip, REED_TIP);
      b.tri(f0, f1, m1, 1);
      b.tri(f0, m1, m0, 1);
      b.tri(m0, m1, t, 1);
    }
  }
  // Cattails: a thin stem with a brown head.
  for (let k = 0; k < 4; k++) {
    const a = (k / 4) * Math.PI * 2 + 0.8;
    const r = 0.12 + 0.12 * k;
    const x = Math.cos(a) * r;
    const z = Math.sin(a) * r;
    const top = 1.75 + 0.12 * k;
    tube(b, { path: [[x, -0.15, z], [x + 0.04, top - 0.35, z]], radii: [0.018, 0.012], sides: 3, colors: [REED, REED], plantHeight: REEDS_H, foliage: 1 });
    tube(b, {
      path: [[x + 0.04, top - 0.35, z], [x + 0.045, top, z]],
      radii: [0.045, 0.045],
      sides: 5,
      colors: [CATTAIL, CATTAIL],
      tip: [x + 0.05, top + 0.12, z],
      tipColor: REED,
      plantHeight: REEDS_H,
      foliage: 0,
    });
  }
  return b.build();
}

function reedsSimple(rng: Rng): ModelData {
  const b = new ModelBuilder();
  const blades = 8;
  for (let k = 0; k < blades; k++) {
    const a = (k / blades) * Math.PI * 2 + rng.next() * 0.5;
    const out = 0.2 + rng.next() * 0.35;
    const foot: V3 = [Math.cos(a) * out, -0.15, Math.sin(a) * out];
    const h = 1.4 + rng.next() * 0.7;
    const lean = 0.3 + rng.next() * 0.3;
    const tip: V3 = [foot[0] + Math.cos(a) * lean, foot[1] + h, foot[2] + Math.sin(a) * lean];
    const side: V3 = [-Math.sin(a + 0.6), 0, Math.cos(a + 0.6)];
    const n: V3 = norm(cross(sub(tip, foot), side));
    for (const nn of [n, scale3(n, -1)]) {
      const v = (p: V3, c: V3): Vtx => ({ p, n: nn, c, w: windAt(p[1], REEDS_H) });
      b.tri(v([foot[0] - side[0] * 0.07, foot[1], foot[2] - side[2] * 0.07], REED), v([foot[0] + side[0] * 0.07, foot[1], foot[2] + side[2] * 0.07], REED), v(tip, REED_TIP), 1);
    }
  }
  return b.build(SIMPLE_VERTS);
}

/** Builds every species' models (deterministic: same models in every world). */
export function buildModels(): SpeciesModels {
  const rng = new Rng(0x5eed);
  const detail: ModelData[][] = [];
  const simple: ModelData[][] = [];
  const distant: (ModelData | null)[][] = [];
  for (let s = 0; s < SPECIES_COUNT; s++) {
    detail.push([]);
    simple.push([]);
    distant.push([]);
  }
  const one = (s: number, d: ModelData, m: ModelData): void => {
    detail[s].push(d);
    simple[s].push(m);
    distant[s].push(null);
  };
  // Each tree variant has its own random stream, so changing one leaves the others alone.
  for (let v = 0; v < variantCount(SP_CONIFER); v++) {
    const r = new Rng(0xc0f1 + v * 0x9e37);
    const plan = planConifer(r);
    detail[SP_CONIFER].push(coniferDetail(plan, r));
    simple[SP_CONIFER].push(coniferSimple(plan, r));
    distant[SP_CONIFER].push(coniferDistant(plan, r));
  }
  for (let v = 0; v < variantCount(SP_BROADLEAF); v++) {
    const r = new Rng(0xb10a + v * 0x9e37);
    const plan = planBroadleaf(r);
    detail[SP_BROADLEAF].push(broadleafDetail(plan, r));
    simple[SP_BROADLEAF].push(broadleafSimple(plan));
    distant[SP_BROADLEAF].push(broadleafDistant(plan));
  }
  for (let v = 0; v < variantCount(SP_JUNGLE); v++) {
    const r = new Rng(0x1a9e + v * 0x9e37);
    const plan = planJungle(r);
    detail[SP_JUNGLE].push(jungleDetail(plan, r));
    simple[SP_JUNGLE].push(jungleSimple(plan));
    distant[SP_JUNGLE].push(jungleDistant(plan));
  }
  one(SP_PALM, palmDetail(rng), palmSimple());
  one(SP_CACTUS, cactusDetail(), cactusSimple());
  one(SP_BUSH, bushDetail(rng), bushSimple());
  one(SP_ROCK, rockDetail(rng), rockSimple(rng));
  one(SP_DEAD, deadDetail(), deadSimple());
  one(SP_REEDS, reedsDetail(rng), reedsSimple(rng));
  return { detail, simple, distant };
}
