/**
 * Building geometry: every building and structure whose centre lies in a
 * chunk, merged into one indexed mesh (one draw call per chunk). Built in
 * the generation workers from the island plan alone.
 *
 * Buildings are assembled from parts:
 *  - walls with door and window openings (reveals, glass panes inset), and a
 *    plinth band; inside the ground floor, plastered wall faces, a floor and
 *    a ceiling, and the furniture (upper floors are sealed: their windows
 *    are glass, with nothing behind);
 *  - gable, hip, flat (with a parapet) or gambrel roofs, with overhangs,
 *    undersides and fascias; a front porch with posts and a shed roof;
 *  - the church's tower and spire;
 *  - structures: the gas station's canopy, pillars and pumps, and the water
 *    tower's legs, tank and roof.
 *
 * Vertices: chunk-local position (float32), normal (int8 × 4, w unused) and
 * colour (sRGB bytes; alpha = material id, +128 for interior surfaces, which
 * see little of the sky). Faces are flat (no shared vertices).
 *
 * Pure module (no three).
 */
import { CHUNK_SIZE } from '../config.ts';
import { type Building, type BuildingKind, type Furniture, WALL } from '../world/buildings.ts';
import type { Rect } from '../world/geometry.ts';
import type { Site, Structure } from '../world/towns.ts';

export const MAT_PLAIN = 0;
export const MAT_SIDING = 1;
export const MAT_BRICK = 2;
export const MAT_SHINGLE = 3;
export const MAT_METAL = 4;
export const MAT_GLASS = 5;
export const MAT_LOGS = 6;
export const MAT_BOARDS = 7;
/** Added to a material id for surfaces inside a building. */
export const MAT_INTERIOR = 128;

export interface TownMeshData {
  /** Chunk-local positions, 3 floats per vertex. */
  positions: Float32Array;
  /** Normals, 4 signed bytes per vertex (w = 0). */
  normals: Int8Array;
  /** sRGB colour and material (see MAT_*), 4 bytes per vertex. */
  colors: Uint8Array;
  indices: Uint32Array;
  minY: number;
  maxY: number;
  /** Buildings and structures in the mesh. */
  count: number;
}

export function townMeshTransferables(t: TownMeshData): ArrayBuffer[] {
  return [t.positions.buffer, t.normals.buffer, t.colors.buffer, t.indices.buffer] as ArrayBuffer[];
}

type Color = readonly [number, number, number];
/** A local point: (a, b, y). */
type P3 = readonly [number, number, number];

/** Mesh accumulator in a building's local frame (see buildings.ts). */
class MeshBuilder {
  private readonly pos: number[] = [];
  private readonly nrm: number[] = [];
  private readonly col: number[] = [];
  private readonly idx: number[] = [];
  private vcount = 0;
  minY = Infinity;
  maxY = -Infinity;
  private readonly ox: number;
  private readonly oz: number;
  private fx = 0;
  private fz = 0;
  private ax = 1;
  private az = 0;

  constructor(ox: number, oz: number) {
    this.ox = ox;
    this.oz = oz;
  }

  frame(r: Rect): void {
    this.fx = r.x - this.ox;
    this.fz = r.z - this.oz;
    this.ax = r.ax;
    this.az = r.az;
  }

  /** A convex polygon (3 or 4 local points) facing local normal n; winding follows n. */
  poly(p: readonly P3[], n: P3, c: Color, mat: number): void {
    const { ax, az } = this;
    let nx = n[0] * ax - n[1] * az;
    let nz = n[0] * az + n[1] * ax;
    let ny = n[2];
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    nx /= l;
    ny /= l;
    nz /= l;
    const wx: number[] = [];
    const wz: number[] = [];
    for (const q of p) {
      wx.push(this.fx + q[0] * ax - q[1] * az);
      wz.push(this.fz + q[0] * az + q[1] * ax);
    }
    // Geometric normal of the first triangle (counter-clockwise faces front).
    const e1x = (wx[1] ?? 0) - (wx[0] ?? 0);
    const e1y = (p[1]?.[2] ?? 0) - (p[0]?.[2] ?? 0);
    const e1z = (wz[1] ?? 0) - (wz[0] ?? 0);
    const e2x = (wx[2] ?? 0) - (wx[0] ?? 0);
    const e2y = (p[2]?.[2] ?? 0) - (p[0]?.[2] ?? 0);
    const e2z = (wz[2] ?? 0) - (wz[0] ?? 0);
    const gx = e1y * e2z - e1z * e2y;
    const gy = e1z * e2x - e1x * e2z;
    const gz = e1x * e2y - e1y * e2x;
    const flip = gx * nx + gy * ny + gz * nz < 0;
    const base = this.vcount;
    const m = p.length;
    for (let k = 0; k < m; k++) {
      const q = p[k];
      if (!q) continue;
      const y = q[2];
      this.pos.push(wx[k] ?? 0, y, wz[k] ?? 0);
      this.nrm.push(Math.round(nx * 127), Math.round(ny * 127), Math.round(nz * 127), 0);
      this.col.push(c[0], c[1], c[2], mat);
      if (y < this.minY) this.minY = y;
      if (y > this.maxY) this.maxY = y;
    }
    this.vcount += m;
    for (let k = 1; k < m - 1; k++) {
      if (flip) this.idx.push(base, base + k + 1, base + k);
      else this.idx.push(base, base + k, base + k + 1);
    }
  }

  quad(p0: P3, p1: P3, p2: P3, p3: P3, n: P3, c: Color, mat: number): void {
    this.poly([p0, p1, p2, p3], n, c, mat);
  }

  /** Axis-aligned box in the local frame; `bottom` adds the downward face. */
  box(a0: number, a1: number, b0: number, b1: number, y0: number, y1: number, c: Color, mat: number, bottom = false, top: Color = c): void {
    this.quad([a0, b0, y1], [a1, b0, y1], [a1, b1, y1], [a0, b1, y1], [0, 0, 1], top, mat);
    if (bottom) this.quad([a0, b0, y0], [a1, b0, y0], [a1, b1, y0], [a0, b1, y0], [0, 0, -1], c, mat);
    this.quad([a1, b0, y0], [a1, b1, y0], [a1, b1, y1], [a1, b0, y1], [1, 0, 0], c, mat);
    this.quad([a0, b0, y0], [a0, b1, y0], [a0, b1, y1], [a0, b0, y1], [-1, 0, 0], c, mat);
    this.quad([a0, b1, y0], [a1, b1, y0], [a1, b1, y1], [a0, b1, y1], [0, 1, 0], c, mat);
    this.quad([a0, b0, y0], [a1, b0, y0], [a1, b0, y1], [a0, b0, y1], [0, -1, 0], c, mat);
  }

  get empty(): boolean {
    return this.vcount === 0;
  }

  finish(count: number): TownMeshData {
    return {
      positions: new Float32Array(this.pos),
      normals: new Int8Array(this.nrm),
      colors: new Uint8Array(this.col),
      indices: new Uint32Array(this.idx),
      minY: this.minY,
      maxY: this.maxY,
      count,
    };
  }
}

// --- Colours ------------------------------------------------------------------

const PAINT: readonly Color[] = [
  [236, 232, 220],
  [226, 214, 180],
  [214, 200, 150],
  [170, 190, 200],
  [160, 176, 150],
  [190, 186, 178],
  [205, 172, 152],
  [140, 152, 162],
];
const SHINGLE: readonly Color[] = [
  [70, 70, 72],
  [92, 74, 62],
  [110, 54, 46],
  [72, 84, 96],
  [74, 88, 70],
];
const METAL_ROOF: readonly Color[] = [
  [122, 126, 128],
  [128, 54, 42],
  [96, 104, 98],
];
const BRICK: readonly Color[] = [
  [150, 78, 60],
  [168, 118, 88],
  [128, 124, 118],
  [160, 84, 64],
];
const TRIM_LIGHT: Color = [238, 236, 230];
const TRIM_DARK: Color = [64, 60, 56];
const PLINTH: Color = [118, 116, 110];
const GLASS: Color = [42, 54, 62];
const PLASTER: Color = [206, 198, 184];
const CEILING: Color = [214, 210, 200];
const FLOOR: Color = [132, 98, 66];
const TAR: Color = [62, 62, 64];
const DECK: Color = [128, 102, 76];
const DARK: Color = [26, 26, 28];

function pick<T>(list: readonly T[], bits: number): T {
  const v = list[bits % list.length];
  if (v === undefined) throw new Error('empty palette');
  return v;
}

interface Look {
  wall: Color;
  wallMat: number;
  roof: Color;
  roofMat: number;
  trim: Color;
}

/** Wall and roof colours of a building, from its seeded variant bits. */
function look(b: Building): Look {
  const v = b.variant >>> 0;
  const r0 = v & 0xff;
  const r1 = (v >>> 8) & 0xff;
  const r2 = (v >>> 16) & 0xff;
  const trim = (v >>> 24) & 1 ? TRIM_DARK : TRIM_LIGHT;
  switch (b.kind) {
    case 'house':
    case 'cottage':
    case 'farmhouse':
      return { wall: pick(PAINT, r0), wallMat: MAT_SIDING, roof: pick(SHINGLE, r1), roofMat: MAT_SHINGLE, trim };
    case 'shop':
      return r2 < 140
        ? { wall: pick(BRICK, r0), wallMat: MAT_BRICK, roof: TAR, roofMat: MAT_PLAIN, trim }
        : { wall: pick(PAINT, r0), wallMat: MAT_PLAIN, roof: TAR, roofMat: MAT_PLAIN, trim };
    case 'church':
      return { wall: TRIM_LIGHT, wallMat: MAT_SIDING, roof: pick(SHINGLE, r1 & 1 ? 0 : 3), roofMat: MAT_SHINGLE, trim: TRIM_LIGHT };
    case 'store':
      return { wall: r0 & 1 ? [176, 158, 130] : [146, 144, 138], wallMat: MAT_BRICK, roof: TAR, roofMat: MAT_PLAIN, trim: TRIM_DARK };
    case 'school':
      return { wall: [160, 84, 64], wallMat: MAT_BRICK, roof: pick(SHINGLE, r1), roofMat: MAT_SHINGLE, trim: TRIM_LIGHT };
    case 'gas':
      return { wall: [232, 232, 228], wallMat: MAT_PLAIN, roof: TAR, roofMat: MAT_PLAIN, trim: [178, 42, 38] };
    case 'barn':
      return {
        wall: r0 & 1 ? [140, 48, 38] : [122, 112, 100],
        wallMat: MAT_BOARDS,
        roof: pick(METAL_ROOF, r1),
        roofMat: MAT_METAL,
        trim: TRIM_LIGHT,
      };
    case 'cabin':
      return { wall: r0 & 1 ? [122, 86, 58] : [98, 72, 52], wallMat: MAT_LOGS, roof: r1 & 1 ? [70, 82, 62] : [82, 66, 54], roofMat: MAT_SHINGLE, trim: TRIM_DARK };
  }
}

// --- Openings -----------------------------------------------------------------

/** An opening in a wall face: u along the face, y absolute. */
interface Opening {
  u0: number;
  u1: number;
  y0: number;
  y1: number;
  door: boolean;
  /** On the ground floor (seen from inside too). */
  ground: boolean;
}

interface WindowSpec {
  width: number;
  sill: number;
  head: number;
  spacing: number;
}

const WINDOWS: Record<BuildingKind, WindowSpec> = {
  house: { width: 0.9, sill: 0.9, head: 2.2, spacing: 2.8 },
  cottage: { width: 0.8, sill: 0.9, head: 2.1, spacing: 2.6 },
  farmhouse: { width: 0.9, sill: 0.9, head: 2.2, spacing: 2.8 },
  cabin: { width: 0.7, sill: 1.0, head: 2.0, spacing: 2.6 },
  shop: { width: 1.0, sill: 0.9, head: 2.4, spacing: 2.6 },
  church: { width: 1.1, sill: 1.6, head: 5.0, spacing: 3.6 },
  store: { width: 2.4, sill: 0.6, head: 3.0, spacing: 3.4 },
  school: { width: 1.6, sill: 0.9, head: 2.7, spacing: 2.6 },
  gas: { width: 2.0, sill: 0.6, head: 2.6, spacing: 3.0 },
  barn: { width: 0.8, sill: 3.4, head: 4.2, spacing: 4.5 },
};

/** Faces of the walls: 0 front (a = +ha), 1 back, 2 right (b = +hb), 3 left. */
const FRONT = 0;
const BACK = 1;

interface Side {
  /** Point at u = 0 on the outer face, the direction of u, the outward normal. */
  pa: number;
  pb: number;
  ta: number;
  tb: number;
  na: number;
  nb: number;
  /** u range of the outer face. */
  u0: number;
  u1: number;
}

function sides(b: Building): Side[] {
  const { ha, hb } = b;
  return [
    { pa: ha, pb: 0, ta: 0, tb: 1, na: 1, nb: 0, u0: -hb, u1: hb },
    { pa: -ha, pb: 0, ta: 0, tb: 1, na: -1, nb: 0, u0: -hb, u1: hb },
    { pa: 0, pb: hb, ta: 1, tb: 0, na: 0, nb: 1, u0: -ha, u1: ha },
    { pa: 0, pb: -hb, ta: 1, tb: 0, na: 0, nb: -1, u0: -ha, u1: ha },
  ];
}

/** Window centres along a face of length `length` (u from −length/2), clear of the corners. */
function windowCentres(length: number, spec: WindowSpec): number[] {
  const usable = length - 1.8;
  if (usable < spec.width) return [];
  const n = Math.floor((usable - spec.width) / spec.spacing) + 1;
  const out: number[] = [];
  for (let k = 0; k < n; k++) out.push((k - (n - 1) / 2) * spec.spacing);
  return out;
}

function openings(b: Building, side: number, s: Side): Opening[] {
  const F = b.floor;
  const sh = b.storeyHeight;
  const out: Opening[] = [];
  const spec = WINDOWS[b.kind];
  const d = b.door;
  const length = s.u1 - s.u0;
  if (side === FRONT) out.push({ u0: d.offset - d.width / 2, u1: d.offset + d.width / 2, y0: F, y1: F + d.height, door: true, ground: true });
  for (let st = 0; st < b.storeys; st++) {
    const base = F + st * sh;
    let spec2 = spec;
    if (b.kind === 'shop' && side === FRONT && st === 0) spec2 = { width: 2.2, sill: 0.5, head: 2.7, spacing: 3.2 };
    // The church has windows down its sides only; the store and the gas kiosk at the front only; the barn none at the back.
    if (b.kind === 'church' && side <= BACK) continue;
    if ((b.kind === 'store' || b.kind === 'gas') && side !== FRONT && st === 0 && length > 6) spec2 = { ...spec, width: 1.0, sill: 1.2, head: 2.4, spacing: 5 };
    if (b.kind === 'barn' && side === BACK) continue;
    for (const c of windowCentres(length, spec2)) {
      const w = spec2.width;
      if (side === FRONT && st === 0 && Math.abs(c - d.offset) < w / 2 + d.width / 2 + 0.35) continue;
      out.push({ u0: c - w / 2, u1: c + w / 2, y0: base + spec2.sill, y1: base + Math.min(spec2.head, sh - 0.35), door: false, ground: st === 0 });
    }
  }
  return out;
}

interface Band {
  y0: number;
  y1: number;
  c: Color;
  mat: number;
}

/**
 * A wall face from u0 to u1 and y0 to y1, at depth `depth` inward from the
 * side's outer face, facing `sign` (1 outward, −1 inward), with holes.
 */
function face(m: MeshBuilder, s: Side, depth: number, sign: number, u0: number, u1: number, holes: readonly Opening[], bands: readonly Band[]): void {
  const at = (u: number, y: number): P3 => [s.pa + s.ta * u - s.na * depth, s.pb + s.tb * u - s.nb * depth, y];
  const n: P3 = [s.na * sign, s.nb * sign, 0];
  const us = [u0, u1];
  for (const h of holes) {
    if (h.u0 > u0 && h.u0 < u1) us.push(h.u0);
    if (h.u1 > u0 && h.u1 < u1) us.push(h.u1);
  }
  us.sort((p, q) => p - q);
  const y0 = bands[0]?.y0 ?? 0;
  const y1 = bands[bands.length - 1]?.y1 ?? 0;
  for (let k = 0; k + 1 < us.length; k++) {
    const ua = us[k] ?? 0;
    const ub = us[k + 1] ?? 0;
    if (ub - ua < 1e-4) continue;
    const um = (ua + ub) / 2;
    const hs = holes.filter((h) => h.u0 < um && um < h.u1).sort((p, q) => p.y0 - q.y0);
    const segs: [number, number][] = [];
    let y = y0;
    for (const h of hs) {
      if (h.y0 > y) segs.push([y, Math.min(h.y0, y1)]);
      y = Math.max(y, h.y1);
    }
    if (y < y1) segs.push([y, y1]);
    for (const [lo, hi] of segs) {
      for (const band of bands) {
        const a = Math.max(lo, band.y0);
        const b = Math.min(hi, band.y1);
        if (b - a > 1e-4) m.quad(at(ua, a), at(ub, a), at(ub, b), at(ua, b), n, band.c, band.mat);
      }
    }
  }
}

/** Jambs, head and sill of an opening, through the wall; and its glass pane. */
function reveal(m: MeshBuilder, s: Side, h: Opening, trim: Color, interior: boolean): void {
  const at = (u: number, depth: number, y: number): P3 => [s.pa + s.ta * u - s.na * depth, s.pb + s.tb * u - s.nb * depth, y];
  const D = h.ground ? WALL : WALL / 2;
  m.quad(at(h.u0, 0, h.y0), at(h.u0, D, h.y0), at(h.u0, D, h.y1), at(h.u0, 0, h.y1), [s.ta, s.tb, 0], trim, MAT_PLAIN);
  m.quad(at(h.u1, 0, h.y0), at(h.u1, D, h.y0), at(h.u1, D, h.y1), at(h.u1, 0, h.y1), [-s.ta, -s.tb, 0], trim, MAT_PLAIN);
  m.quad(at(h.u0, 0, h.y1), at(h.u1, 0, h.y1), at(h.u1, D, h.y1), at(h.u0, D, h.y1), [0, 0, -1], trim, MAT_PLAIN);
  if (h.door) {
    // Threshold, just above the pad.
    m.quad(at(h.u0, 0, h.y0 + 0.02), at(h.u1, 0, h.y0 + 0.02), at(h.u1, D, h.y0 + 0.02), at(h.u0, D, h.y0 + 0.02), [0, 0, 1], DECK, MAT_BOARDS);
    return;
  }
  m.quad(at(h.u0, 0, h.y0), at(h.u1, 0, h.y0), at(h.u1, D, h.y0), at(h.u0, D, h.y0), [0, 0, 1], trim, MAT_PLAIN);
  const g = WALL / 2;
  m.quad(at(h.u0, g, h.y0), at(h.u1, g, h.y0), at(h.u1, g, h.y1), at(h.u0, g, h.y1), [s.na, s.nb, 0], GLASS, MAT_GLASS);
  if (interior && h.ground) m.quad(at(h.u0, g, h.y0), at(h.u1, g, h.y0), at(h.u1, g, h.y1), at(h.u0, g, h.y1), [-s.na, -s.nb, 0], GLASS, MAT_GLASS | MAT_INTERIOR);
}

// --- Roofs --------------------------------------------------------------------

const EAVE = 0.4;
const RAKE = 0.3;
const FASCIA = 0.16;

/**
 * Roof axes: p along the ridge, q across. A gable, hip or gambrel ridge runs
 * along the building's longer side.
 */
interface RoofFrame {
  alongA: boolean;
  P: number;
  Q: number;
}

function roofFrame(b: Building): RoofFrame {
  const alongA = b.ha >= b.hb;
  return { alongA, P: alongA ? b.ha : b.hb, Q: alongA ? b.hb : b.ha };
}

function rp(f: RoofFrame, p: number, q: number, y: number): P3 {
  return f.alongA ? [p, q, y] : [q, p, y];
}

function rn(f: RoofFrame, np: number, nq: number, ny: number): P3 {
  return f.alongA ? [np, nq, ny] : [nq, np, ny];
}

/** Top of the roof above the wall top, m. */
function roofRise(b: Building): number {
  const f = roofFrame(b);
  if (b.roof === 'flat') return 0.6;
  if (b.roof === 'gambrel') return gambrel(f).ridge;
  return b.roofPitch * f.Q;
}

function gambrel(f: RoofFrame): { knuckle: number; kneeY: number; ridge: number; low: number } {
  const knuckle = 0.5 * f.Q;
  const low = 1.7;
  const kneeY = low * (f.Q - knuckle);
  return { knuckle, kneeY, ridge: kneeY + 0.55 * knuckle, low };
}

/** A sloped roof plane between two edges (p0..p1 at q0, y0) and (p2..p3 at q1, y1), with underside and fascia. */
function slab(m: MeshBuilder, f: RoofFrame, e0: [number, number, number, number], e1: [number, number, number, number], top: Color, under: Color, mat: number): void {
  // e = [pStart, pEnd, q, y]
  const a0 = rp(f, e0[0], e0[2], e0[3]);
  const a1 = rp(f, e0[1], e0[2], e0[3]);
  const b1 = rp(f, e1[1], e1[2], e1[3]);
  const b0 = rp(f, e1[0], e1[2], e1[3]);
  const dq = e1[2] - e0[2];
  const dy = e1[3] - e0[3];
  // Upward normal of the plane in (p, q, y): perpendicular to (0, dq, dy).
  const s = dq > 0 ? 1 : -1;
  const n = rn(f, 0, -dy * s, Math.abs(dq));
  const nd = rn(f, 0, dy * s, -Math.abs(dq));
  m.quad(a0, a1, b1, b0, n, top, mat);
  m.quad(a0, a1, b1, b0, nd, under, MAT_PLAIN);
}

function roofs(m: MeshBuilder, b: Building, L: Look, top: number): void {
  const f = roofFrame(b);
  const soffit = L.trim;
  const P = f.P + RAKE;
  if (b.roof === 'flat') {
    flatRoof(m, b, L, top);
    return;
  }
  if (b.roof === 'gable') {
    const Q = f.Q + EAVE;
    const eave = top - b.roofPitch * EAVE;
    const ridge = top + b.roofPitch * f.Q;
    for (const s of [-1, 1]) {
      slab(m, f, [-P, P, s * Q, eave], [-P, P, 0, ridge], L.roof, soffit, L.roofMat);
      // Eave fascia.
      m.quad(rp(f, -P, s * Q, eave - FASCIA), rp(f, P, s * Q, eave - FASCIA), rp(f, P, s * Q, eave), rp(f, -P, s * Q, eave), rn(f, 0, s, 0), soffit, MAT_PLAIN);
    }
    for (const e of [-1, 1]) {
      // Gable end wall, then the rake fascias.
      m.poly([rp(f, e * f.P, -f.Q, top), rp(f, e * f.P, f.Q, top), rp(f, e * f.P, 0, ridge)], rn(f, e, 0, 0), L.wall, L.wallMat);
      for (const s of [-1, 1]) {
        m.quad(rp(f, e * P, s * Q, eave - FASCIA), rp(f, e * P, 0, ridge - FASCIA), rp(f, e * P, 0, ridge), rp(f, e * P, s * Q, eave), rn(f, e, 0, 0), soffit, MAT_PLAIN);
      }
    }
    return;
  }
  if (b.roof === 'hip') {
    const o = EAVE;
    const Pp = f.P + o;
    const Q = f.Q + o;
    const eave = top - b.roofPitch * o;
    const ridge = top + b.roofPitch * f.Q;
    const R = Math.max(0, Pp - Q);
    for (const s of [-1, 1]) {
      const n = rn(f, 0, s * b.roofPitch, 1);
      const nd = rn(f, 0, -s * b.roofPitch, -1);
      const pts = [rp(f, -Pp, s * Q, eave), rp(f, Pp, s * Q, eave), rp(f, R, 0, ridge), rp(f, -R, 0, ridge)];
      m.poly(pts, n, L.roof, L.roofMat);
      m.poly(pts, nd, soffit, MAT_PLAIN);
      m.quad(rp(f, -Pp, s * Q, eave - FASCIA), rp(f, Pp, s * Q, eave - FASCIA), rp(f, Pp, s * Q, eave), rp(f, -Pp, s * Q, eave), rn(f, 0, s, 0), soffit, MAT_PLAIN);
    }
    for (const e of [-1, 1]) {
      const n = rn(f, e * b.roofPitch, 0, 1);
      const nd = rn(f, -e * b.roofPitch, 0, -1);
      const pts = [rp(f, e * Pp, -Q, eave), rp(f, e * Pp, Q, eave), rp(f, e * R, 0, ridge)];
      m.poly(pts, n, L.roof, L.roofMat);
      m.poly(pts, nd, soffit, MAT_PLAIN);
      m.quad(rp(f, e * Pp, -Q, eave - FASCIA), rp(f, e * Pp, Q, eave - FASCIA), rp(f, e * Pp, Q, eave), rp(f, e * Pp, -Q, eave), rn(f, e, 0, 0), soffit, MAT_PLAIN);
    }
    return;
  }
  // Gambrel: steep lower slopes, shallow upper ones.
  const g = gambrel(f);
  const Q = f.Q + EAVE;
  const eave = top - g.low * EAVE;
  const knee = top + g.kneeY;
  const ridge = top + g.ridge;
  for (const s of [-1, 1]) {
    slab(m, f, [-P, P, s * Q, eave], [-P, P, s * g.knuckle, knee], L.roof, soffit, L.roofMat);
    slab(m, f, [-P, P, s * g.knuckle, knee], [-P, P, 0, ridge], L.roof, soffit, L.roofMat);
    m.quad(rp(f, -P, s * Q, eave - FASCIA), rp(f, P, s * Q, eave - FASCIA), rp(f, P, s * Q, eave), rp(f, -P, s * Q, eave), rn(f, 0, s, 0), soffit, MAT_PLAIN);
  }
  for (const e of [-1, 1]) {
    const p = e * f.P;
    m.quad(rp(f, p, -f.Q, top), rp(f, p, f.Q, top), rp(f, p, g.knuckle, knee), rp(f, p, -g.knuckle, knee), rn(f, e, 0, 0), L.wall, L.wallMat);
    m.poly([rp(f, p, -g.knuckle, knee), rp(f, p, g.knuckle, knee), rp(f, p, 0, ridge)], rn(f, e, 0, 0), L.wall, L.wallMat);
  }
}

/** Flat roof inside a parapet: the roof surface, the parapet's inner faces and its cap. */
function flatRoof(m: MeshBuilder, b: Building, L: Look, top: number): void {
  const { ha, hb } = b;
  const W = WALL;
  const cap = top + 0.6;
  m.quad([-ha + W, -hb + W, top], [ha - W, -hb + W, top], [ha - W, hb - W, top], [-ha + W, hb - W, top], [0, 0, 1], TAR, MAT_PLAIN);
  // Inner parapet faces.
  m.quad([ha - W, -hb + W, top], [ha - W, hb - W, top], [ha - W, hb - W, cap], [ha - W, -hb + W, cap], [-1, 0, 0], L.wall, L.wallMat);
  m.quad([-ha + W, -hb + W, top], [-ha + W, hb - W, top], [-ha + W, hb - W, cap], [-ha + W, -hb + W, cap], [1, 0, 0], L.wall, L.wallMat);
  m.quad([-ha + W, hb - W, top], [ha - W, hb - W, top], [ha - W, hb - W, cap], [-ha + W, hb - W, cap], [0, -1, 0], L.wall, L.wallMat);
  m.quad([-ha + W, -hb + W, top], [ha - W, -hb + W, top], [ha - W, -hb + W, cap], [-ha + W, -hb + W, cap], [0, 1, 0], L.wall, L.wallMat);
  // Cap.
  m.quad([ha - W, -hb, cap], [ha, -hb, cap], [ha, hb, cap], [ha - W, hb, cap], [0, 0, 1], L.trim, MAT_PLAIN);
  m.quad([-ha, -hb, cap], [-ha + W, -hb, cap], [-ha + W, hb, cap], [-ha, hb, cap], [0, 0, 1], L.trim, MAT_PLAIN);
  m.quad([-ha + W, hb - W, cap], [ha - W, hb - W, cap], [ha - W, hb, cap], [-ha + W, hb, cap], [0, 0, 1], L.trim, MAT_PLAIN);
  m.quad([-ha + W, -hb, cap], [ha - W, -hb, cap], [ha - W, -hb + W, cap], [-ha + W, -hb + W, cap], [0, 0, 1], L.trim, MAT_PLAIN);
}

// --- Buildings ----------------------------------------------------------------

/** Plinth band: from below the pad to this height above the floor, m. */
const PLINTH_TOP = 0.35;
const FOUNDATION = 0.6;

const FURNITURE_COLOR: Record<Furniture['kind'], Color> = {
  counter: [150, 120, 92],
  shelf: [128, 132, 136],
  table: [122, 88, 58],
  cupboard: [110, 80, 54],
  bed: [168, 158, 146],
  sofa: [112, 82, 70],
  pew: [100, 70, 46],
  altar: [196, 188, 170],
  desk: [122, 92, 62],
  bookcase: [96, 68, 46],
  hay: [204, 174, 96],
  workbench: [118, 96, 72],
  bin: [80, 92, 86],
};

function building(m: MeshBuilder, b: Building): void {
  m.frame(b);
  const L = look(b);
  const F = b.floor;
  const sh = b.storeyHeight;
  const H = b.storeys * sh;
  const top = F + H;
  const wallTop = b.roof === 'flat' ? top + 0.6 : top;
  const W = WALL;
  const bands: Band[] = [
    { y0: F - FOUNDATION, y1: F + PLINTH_TOP, c: PLINTH, mat: MAT_PLAIN },
    { y0: F + PLINTH_TOP, y1: wallTop, c: L.wall, mat: L.wallMat },
  ];
  const inner: Band[] = [{ y0: F, y1: F + sh, c: PLASTER, mat: MAT_PLAIN | MAT_INTERIOR }];
  const all = sides(b);
  all.forEach((s, k) => {
    const holes = openings(b, k, s);
    face(m, s, 0, 1, s.u0, s.u1, holes, bands);
    // Inner faces of the ground floor; the side walls run between the front and back walls.
    const iu0 = s.u0 + W;
    const iu1 = s.u1 - W;
    face(m, s, W, -1, iu0, iu1, holes.filter((h) => h.ground), inner);
    for (const h of holes) reveal(m, s, h, L.trim, true);
  });
  // Floor and ceiling of the ground floor.
  const a0 = -b.ha + W;
  const a1 = b.ha - W;
  const b0 = -b.hb + W;
  const b1 = b.hb - W;
  m.quad([a0, b0, F + 0.02], [a1, b0, F + 0.02], [a1, b1, F + 0.02], [a0, b1, F + 0.02], [0, 0, 1], FLOOR, MAT_BOARDS | MAT_INTERIOR);
  m.quad([a0, b0, F + sh], [a1, b0, F + sh], [a1, b1, F + sh], [a0, b1, F + sh], [0, 0, -1], CEILING, MAT_PLAIN | MAT_INTERIOR);
  for (const f of b.furniture) {
    const c = FURNITURE_COLOR[f.kind];
    m.box(f.a0, f.a1, f.b0, f.b1, F + 0.02, F + f.height, c, (f.kind === 'shelf' || f.kind === 'bin' ? MAT_PLAIN : MAT_BOARDS) | MAT_INTERIOR);
  }
  roofs(m, b, L, top);
  if (b.porch > 0) porch(m, b, L);
  if (b.kind === 'church') steeple(m, b, L, top);
}

function porch(m: MeshBuilder, b: Building, L: Look): void {
  const F = b.floor;
  const a0 = b.ha;
  const a1 = b.ha + b.porch;
  const hb = b.hb;
  const deck = F + 0.1;
  m.box(a0, a1, -hb, hb, F - 0.3, deck, DECK, MAT_BOARDS);
  const attach = b.storeys > 1 ? F + b.storeyHeight - 0.05 : F + b.storeyHeight - 0.5;
  const front = attach - 0.32;
  const post = 0.14;
  const posts = [-hb + 0.12, hb - 0.12 - post];
  if (hb > 4) posts.push(-post / 2);
  for (const pb of posts) m.box(a1 - 0.12 - post, a1 - 0.12, pb, pb + post, deck, front, L.trim, MAT_PLAIN);
  // Shed roof.
  const e = 0.25;
  const n: P3 = [0.32 / b.porch, 0, 1];
  const pts: P3[] = [
    [a0, -hb - 0.1, attach],
    [a1 + e, -hb - 0.1, front - (0.32 * e) / b.porch],
    [a1 + e, hb + 0.1, front - (0.32 * e) / b.porch],
    [a0, hb + 0.1, attach],
  ];
  m.poly(pts, n, L.roof, L.roofMat);
  m.poly(pts.map(([pa, pb, y]): P3 => [pa, pb, y - 0.1]), [-n[0], 0, -1], L.trim, MAT_PLAIN);
  const yf = front - (0.32 * e) / b.porch;
  m.quad([a1 + e, -hb - 0.1, yf - 0.1], [a1 + e, hb + 0.1, yf - 0.1], [a1 + e, hb + 0.1, yf], [a1 + e, -hb - 0.1, yf], [1, 0, 0], L.trim, MAT_PLAIN);
  for (const s of [-1, 1]) {
    const pb = s * (hb + 0.1);
    m.quad([a0, pb, attach - 0.1], [a1 + e, pb, yf - 0.1], [a1 + e, pb, yf], [a0, pb, attach], [0, s, 0], L.trim, MAT_PLAIN);
  }
}

/** The church's tower over its front gable, with a belfry and a spire. */
function steeple(m: MeshBuilder, b: Building, L: Look, top: number): void {
  const s = Math.min(3.6, Math.max(2.8, b.hb * 0.55));
  const a1 = b.ha + 0.2;
  const a0 = a1 - s;
  const b0 = -s / 2;
  const b1 = s / 2;
  const towerTop = top + roofRise(b) + 3.6;
  m.box(a0, a1, b0, b1, top, towerTop, L.wall, L.wallMat, false, L.trim);
  // Belfry openings (dark), just proud of each face.
  const y0 = towerTop - 2.4;
  const y1 = towerTop - 0.6;
  const w = s * 0.25;
  const am = (a0 + a1) / 2;
  const e = 0.02;
  m.quad([a1 + e, -w, y0], [a1 + e, w, y0], [a1 + e, w, y1], [a1 + e, -w, y1], [1, 0, 0], DARK, MAT_PLAIN);
  m.quad([a0 - e, -w, y0], [a0 - e, w, y0], [a0 - e, w, y1], [a0 - e, -w, y1], [-1, 0, 0], DARK, MAT_PLAIN);
  m.quad([am - w, b1 + e, y0], [am + w, b1 + e, y0], [am + w, b1 + e, y1], [am - w, b1 + e, y1], [0, 1, 0], DARK, MAT_PLAIN);
  m.quad([am - w, b0 - e, y0], [am + w, b0 - e, y0], [am + w, b0 - e, y1], [am - w, b0 - e, y1], [0, -1, 0], DARK, MAT_PLAIN);
  // Spire.
  const o = 0.15;
  const apex: P3 = [am, 0, towerTop + 7.5];
  const c00: P3 = [a0 - o, b0 - o, towerTop];
  const c10: P3 = [a1 + o, b0 - o, towerTop];
  const c11: P3 = [a1 + o, b1 + o, towerTop];
  const c01: P3 = [a0 - o, b1 + o, towerTop];
  const k = (s / 2 + o) / 7.5;
  m.poly([c10, c11, apex], [1, 0, k], L.roof, L.roofMat);
  m.poly([c01, c00, apex], [-1, 0, k], L.roof, L.roofMat);
  m.poly([c11, c01, apex], [0, 1, k], L.roof, L.roofMat);
  m.poly([c00, c10, apex], [0, -1, k], L.roof, L.roofMat);
}

// --- Structures ---------------------------------------------------------------

const CANOPY_SLAB = 0.7;

function structure(m: MeshBuilder, s: Structure): void {
  m.frame(s);
  const y0 = s.base;
  if (s.kind === 'canopy') {
    const top = y0 + s.height;
    m.box(-s.ha, s.ha, -s.hb, s.hb, top - CANOPY_SLAB, top, [178, 42, 38], MAT_PLAIN, true, [150, 150, 150]);
    for (const p of s.solids) {
      const a = localOf(s, p);
      if (p.kind === 'pillar') m.box(a[0], a[1], a[2], a[3], y0 - 0.2, top - CANOPY_SLAB, [226, 226, 222], MAT_PLAIN);
      else m.box(a[0], a[1], a[2], a[3], y0 - 0.2, y0 + p.height, [200, 60, 50], MAT_PLAIN, false, [60, 60, 62]);
    }
    // Island under the pumps.
    m.box(-3.6, 3.6, -0.6, 0.6, y0 - 0.2, y0 + 0.15, [150, 148, 142], MAT_PLAIN);
    return;
  }
  // Water tower: legs up to the tank, a cylindrical tank and a conical roof.
  const top = y0 + s.height;
  const tankBottom = top - 7;
  const tankTop = top - 1.6;
  for (const p of s.solids) {
    const a = localOf(s, p);
    m.box(a[0], a[1], a[2], a[3], y0 - 0.3, tankBottom + 0.2, [96, 98, 100], MAT_METAL);
  }
  // Cross braces as thin boxes on each side, at two heights.
  for (const yb of [y0 + (tankBottom - y0) * 0.35, y0 + (tankBottom - y0) * 0.7]) {
    m.box(-2.65, 2.65, -2.72, -2.58, yb - 0.1, yb + 0.1, [96, 98, 100], MAT_METAL, true);
    m.box(-2.65, 2.65, 2.58, 2.72, yb - 0.1, yb + 0.1, [96, 98, 100], MAT_METAL, true);
    m.box(-2.72, -2.58, -2.65, 2.65, yb - 0.1, yb + 0.1, [96, 98, 100], MAT_METAL, true);
    m.box(2.58, 2.72, -2.65, 2.65, yb - 0.1, yb + 0.1, [96, 98, 100], MAT_METAL, true);
  }
  const R = 3.4;
  const N = 16;
  const tank: Color = [170, 172, 168];
  const ring: P3[] = [];
  for (let k = 0; k < N; k++) {
    const t = (k / N) * Math.PI * 2;
    ring.push([R * Math.cos(t), R * Math.sin(t), 0]);
  }
  for (let k = 0; k < N; k++) {
    const p = ring[k] ?? [0, 0, 0];
    const q = ring[(k + 1) % N] ?? [0, 0, 0];
    const mid = (k + 0.5) / N * Math.PI * 2;
    const n: P3 = [Math.cos(mid), Math.sin(mid), 0];
    m.quad([p[0], p[1], tankBottom], [q[0], q[1], tankBottom], [q[0], q[1], tankTop], [p[0], p[1], tankTop], n, tank, MAT_METAL);
    // Bottom (dished, drawn flat) and conical roof.
    m.poly([[0, 0, tankBottom], [q[0], q[1], tankBottom], [p[0], p[1], tankBottom]], [0, 0, -1], tank, MAT_PLAIN);
    const k2 = R / 1.6;
    m.poly([[p[0] * 1.04, p[1] * 1.04, tankTop], [q[0] * 1.04, q[1] * 1.04, tankTop], [0, 0, top]], [Math.cos(mid), Math.sin(mid), k2], [120, 124, 126], MAT_METAL);
  }
}

/** A part's box in its structure's local frame: [a0, a1, b0, b1]. */
function localOf(s: Structure, p: Rect): [number, number, number, number] {
  const dx = p.x - s.x;
  const dz = p.z - s.z;
  const a = dx * s.ax + dz * s.az;
  const b = -dx * s.az + dz * s.ax;
  return [a - p.ha, a + p.ha, b - p.hb, b + p.hb];
}

// --- Chunks -------------------------------------------------------------------

/** Chunk (cx, cz) owning a point: buildings and structures go to the chunk holding their centre. */
export function ownerChunk(x: number, z: number): [number, number] {
  return [Math.floor(x / CHUNK_SIZE), Math.floor(z / CHUNK_SIZE)];
}

/** Everything of the sites owned by chunk (cx, cz), or null if none. */
export function buildTownMesh(sites: readonly Site[], cx: number, cz: number): TownMeshData | null {
  const m = new MeshBuilder(cx * CHUNK_SIZE, cz * CHUNK_SIZE);
  let count = 0;
  for (const site of sites) {
    for (const b of site.buildings) {
      const [ocx, ocz] = ownerChunk(b.x, b.z);
      if (ocx !== cx || ocz !== cz) continue;
      building(m, b);
      count++;
    }
    for (const s of site.structures) {
      const [ocx, ocz] = ownerChunk(s.x, s.z);
      if (ocx !== cx || ocz !== cz) continue;
      structure(m, s);
      count++;
    }
  }
  return m.empty ? null : m.finish(count);
}
