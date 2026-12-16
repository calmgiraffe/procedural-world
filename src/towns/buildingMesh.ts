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
 * Vertices: chunk-local position (float32); normal (int8 × 4, w = the
 * building's weathering seed); colour (sRGB bytes; alpha = material id, +128
 * for interior surfaces, which see little of the sky); and info (uint16 × 4,
 * see INFO_*) for the shader's weathering and patterns. Faces are flat (no
 * shared vertices).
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

/**
 * Info attribute, in cm: x = height above the building's floor + INFO_OFFSET_Y;
 * y = position along the face + INFO_OFFSET_U (walls: along the wall; roofs:
 * along the ridge); z, w = distances to the wall's two corners (INFO_NONE off
 * outer walls). On glass, z is a random value per pane and w is INFO_NONE.
 */
export const INFO_OFFSET_Y = 200;
export const INFO_OFFSET_U = 32768;
export const INFO_NONE = 65535;

export interface TownMeshData {
  /** Chunk-local positions, 3 floats per vertex. */
  positions: Float32Array;
  /** Normals, 4 signed bytes per vertex (w = 0). */
  normals: Int8Array;
  /** sRGB colour and material (see MAT_*), 4 bytes per vertex. */
  colors: Uint8Array;
  /** See INFO_*, 4 per vertex. */
  info: Uint16Array;
  indices: Uint32Array;
  minY: number;
  maxY: number;
  /** Buildings and structures in the mesh. */
  count: number;
}

export function townMeshTransferables(t: TownMeshData): ArrayBuffer[] {
  return [t.positions.buffer, t.normals.buffer, t.colors.buffer, t.info.buffer, t.indices.buffer] as ArrayBuffer[];
}

type Color = readonly [number, number, number];
/** A local point: (a, b, y). */
type P3 = readonly [number, number, number];

/** Mesh accumulator in a building's local frame (see buildings.ts). */
class MeshBuilder {
  private readonly pos: number[] = [];
  private readonly nrm: number[] = [];
  private readonly col: number[] = [];
  private readonly inf: number[] = [];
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
  /** Floor of the current building (heights in the info attribute are above it). */
  floor = 0;
  /** Weathering seed of the current building, −127..127. */
  seed = 0;
  /** While drawing an outer wall: the wall's direction and its corners, in local coordinates. */
  edge: { ta: number; tb: number; lo: number; hi: number } | null = null;
  /** While drawing a glass pane: its random value (0..65534). */
  tag: number | null = null;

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
    // Tangent along the face: horizontal, across the normal (horizontal faces: along a).
    const hl = Math.sqrt(n[0] * n[0] + n[1] * n[1]);
    const ta = hl > 0.01 ? -n[1] / hl : 1;
    const tb = hl > 0.01 ? n[0] / hl : 0;
    const e = this.edge;
    for (let k = 0; k < m; k++) {
      const q = p[k];
      if (!q) continue;
      const y = q[2];
      this.pos.push(wx[k] ?? 0, y, wz[k] ?? 0);
      this.nrm.push(Math.round(nx * 127), Math.round(ny * 127), Math.round(nz * 127), this.seed);
      this.col.push(c[0], c[1], c[2], mat);
      let z = INFO_NONE;
      let w = INFO_NONE;
      if (this.tag !== null) {
        z = this.tag;
      } else if (e) {
        const u = q[0] * e.ta + q[1] * e.tb;
        z = cmInfo(u - e.lo, 0);
        w = cmInfo(e.hi - u, 0);
      }
      this.inf.push(cmInfo(y - this.floor, INFO_OFFSET_Y), cmInfo(q[0] * ta + q[1] * tb, INFO_OFFSET_U), z, w);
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
      info: new Uint16Array(this.inf),
      indices: new Uint32Array(this.idx),
      minY: this.minY,
      maxY: this.maxY,
      count,
    };
  }
}

/** A length in m as an info value: cm plus `offset`, clamped to uint16 (below INFO_NONE). */
function cmInfo(v: number, offset: number): number {
  const c = Math.round(v * 100) + offset;
  return c < 0 ? 0 : c > INFO_NONE - 1 ? INFO_NONE - 1 : c;
}

/** Small integer hash, for seeded detail choices. */
function mix32(v: number, salt: number): number {
  let h = Math.imul((v ^ salt) >>> 0, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

// --- Colours ------------------------------------------------------------------

// One disciplined palette (after mid-century illustration): muted, earthy
// bases for walls and roofs, and a few saturated accents (red, blue, mustard,
// deep green) kept for small parts (doors, shutters, signs, awnings, trim).
const ACCENT_RED: Color = [178, 52, 48];
const ACCENT_BLUE: Color = [70, 110, 150];
const ACCENT_MUSTARD: Color = [210, 160, 60];
const ACCENT_GREEN: Color = [50, 96, 70];
const ACCENT_CREAM: Color = [236, 230, 214];
const ACCENT_DARK: Color = [44, 42, 40];

const PAINT: readonly Color[] = [
  [232, 220, 190], // cream
  [214, 176, 110], // ochre
  [196, 160, 120], // tan
  [158, 168, 130], // sage
  [140, 160, 170], // dusty blue
  [190, 120, 90], // terracotta
  [176, 168, 152], // warm grey
];
const SHINGLE: readonly Color[] = [
  [72, 78, 86], // slate
  [108, 62, 48], // rust brown
  [78, 82, 62], // dark olive
  [62, 60, 58], // charcoal
];
const METAL_ROOF: readonly Color[] = [
  [120, 124, 122],
  [140, 70, 50],
  [98, 104, 86],
];
const BRICK: readonly Color[] = [
  [160, 82, 62],
  [176, 112, 80],
  [140, 74, 58],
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

const SHUTTER: readonly Color[] = [ACCENT_RED, ACCENT_BLUE, ACCENT_GREEN, ACCENT_DARK, ACCENT_CREAM];
const DOOR: readonly Color[] = [ACCENT_RED, ACCENT_BLUE, [120, 82, 54], ACCENT_GREEN, ACCENT_MUSTARD, ACCENT_DARK];
const SIGN: readonly Color[] = [ACCENT_RED, ACCENT_BLUE, ACCENT_MUSTARD, ACCENT_CREAM, ACCENT_DARK];
const AWNING: readonly Color[] = [ACCENT_RED, ACCENT_BLUE, ACCENT_MUSTARD, ACCENT_GREEN];
const CONCRETE: Color = [150, 148, 142];

/** Sun-faded: partway to grey, a little darker. */
function faded(c: Color, k = 0.3): Color {
  const l = 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];
  return [Math.round((c[0] + (l - c[0]) * k) * 0.94), Math.round((c[1] + (l - c[1]) * k) * 0.94), Math.round((c[2] + (l - c[2]) * k) * 0.94)];
}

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
  /** Shutter colour, or null for none. */
  shutters: Color | null;
  door: Color;
  sign: Color;
  awning: Color | null;
  chimney: boolean;
}

/**
 * Colours and details of a building, from its seeded variant bits. Walls and
 * roofs are a little sun-faded; accents stay strong so they read.
 */
function look(b: Building): Look {
  const base = baseLook(b);
  const h = mix32(b.variant, 0x9e3779b9);
  const homely = b.kind === 'house' || b.kind === 'cottage' || b.kind === 'farmhouse';
  return {
    ...base,
    wall: faded(base.wall, 0.15),
    roof: faded(base.roof, 0.1),
    trim: faded(base.trim, 0.05),
    shutters: homely && (h & 3) !== 0 ? faded(pick(SHUTTER, h >>> 2), 0.05) : null,
    door: faded(pick(DOOR, h >>> 5), 0.05),
    sign: faded(pick(SIGN, h >>> 8), 0.05),
    awning: b.kind === 'shop' && ((h >>> 11) & 1) === 1 ? faded(pick(AWNING, h >>> 12), 0.05) : null,
    chimney: (homely || b.kind === 'cabin') && b.roof !== 'flat' && ((h >>> 14) & 3) !== 0,
  };
}

type BaseLook = Pick<Look, 'wall' | 'wallMat' | 'roof' | 'roofMat' | 'trim'>;

function baseLook(b: Building): BaseLook {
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
      return { wall: [160, 82, 62], wallMat: MAT_BRICK, roof: pick(SHINGLE, r1), roofMat: MAT_SHINGLE, trim: TRIM_LIGHT };
    case 'gas':
      return { wall: [232, 232, 228], wallMat: MAT_PLAIN, roof: TAR, roofMat: MAT_PLAIN, trim: ACCENT_RED };
    case 'barn':
      return {
        wall: r0 & 1 ? [150, 56, 44] : [128, 116, 98],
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
  /** Glazing: panes across and up. */
  cols: number;
  rows: number;
}

interface WindowSpec {
  width: number;
  sill: number;
  head: number;
  spacing: number;
  /** Panes across and up. */
  cols?: number;
  rows?: number;
}

const WINDOWS: Record<BuildingKind, WindowSpec> = {
  house: { width: 0.9, sill: 0.9, head: 2.2, spacing: 2.8 },
  cottage: { width: 0.8, sill: 0.9, head: 2.1, spacing: 2.6 },
  farmhouse: { width: 0.9, sill: 0.9, head: 2.2, spacing: 2.8 },
  cabin: { width: 0.7, sill: 1.0, head: 2.0, spacing: 2.6 },
  shop: { width: 1.0, sill: 0.9, head: 2.4, spacing: 2.6 },
  church: { width: 1.1, sill: 1.6, head: 5.0, spacing: 3.6, cols: 1, rows: 4 },
  store: { width: 2.4, sill: 0.6, head: 3.0, spacing: 3.4, cols: 2, rows: 1 },
  school: { width: 1.6, sill: 0.9, head: 2.7, spacing: 2.6, cols: 3, rows: 2 },
  gas: { width: 2.0, sill: 0.6, head: 2.5, spacing: 3.0, cols: 2, rows: 1 },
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
  if (side === FRONT) out.push({ u0: d.offset - d.width / 2, u1: d.offset + d.width / 2, y0: F, y1: F + d.height, door: true, ground: true, cols: 1, rows: 1 });
  for (let st = 0; st < b.storeys; st++) {
    const base = F + st * sh;
    let spec2 = spec;
    // Display windows, under the sign band.
    if (b.kind === 'shop' && side === FRONT && st === 0) spec2 = { width: 2.2, sill: 0.5, head: 2.45, spacing: 3.2, cols: 2, rows: 1 };
    // The church has no windows at the back; the store and the gas kiosk big ones at the front only; the barn none at the back.
    if (b.kind === 'church' && side === BACK) continue;
    if ((b.kind === 'store' || b.kind === 'gas') && side !== FRONT && st === 0 && length > 6) spec2 = { width: 1.0, sill: 1.2, head: 2.4, spacing: 5, cols: 2, rows: 1 };
    if (b.kind === 'barn' && side === BACK) continue;
    for (const c of windowCentres(length, spec2)) {
      const w = spec2.width;
      if (side === FRONT && st === 0 && Math.abs(c - d.offset) < w / 2 + d.width / 2 + 0.35) continue;
      out.push({
        u0: c - w / 2,
        u1: c + w / 2,
        y0: base + spec2.sill,
        y1: base + Math.min(spec2.head, sh - 0.35),
        door: false,
        ground: st === 0,
        cols: spec2.cols ?? 2,
        rows: spec2.rows ?? 2,
      });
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

/** Frame width around openings, and how far frames, sills and trim stand out from the wall, m. */
const FRAME = 0.09;
const FRAME_OUT = 0.05;
const SILL_OUT = 0.14;
const BAR = 0.05;

/** A point on a side at `u` along it, `depth` m in from its outer face (negative: in front of it). */
function sideAt(s: Side, u: number, depth: number, y: number): P3 {
  return [s.pa + s.ta * u - s.na * depth, s.pb + s.tb * u - s.nb * depth, y];
}

/**
 * Jambs and head of an opening, from the face of its frame through the
 * wall; its frame, sill, glass pane and glazing bars; or a door's threshold.
 */
function reveal(m: MeshBuilder, s: Side, h: Opening, trim: Color, seedBits: number): void {
  const at = (u: number, depth: number, y: number): P3 => sideAt(s, u, depth, y);
  const D = h.ground ? WALL : WALL / 2;
  const o = -FRAME_OUT;
  m.quad(at(h.u0, o, h.y0), at(h.u0, D, h.y0), at(h.u0, D, h.y1), at(h.u0, o, h.y1), [s.ta, s.tb, 0], trim, MAT_PLAIN);
  m.quad(at(h.u1, o, h.y0), at(h.u1, D, h.y0), at(h.u1, D, h.y1), at(h.u1, o, h.y1), [-s.ta, -s.tb, 0], trim, MAT_PLAIN);
  m.quad(at(h.u0, o, h.y1), at(h.u1, o, h.y1), at(h.u1, D, h.y1), at(h.u0, D, h.y1), [0, 0, -1], trim, MAT_PLAIN);
  // Frame: its face, and its outer edges back to the wall.
  const f0 = h.u0 - FRAME;
  const f1 = h.u1 + FRAME;
  const fy0 = h.door ? h.y0 : h.y0 - FRAME;
  const fy1 = h.y1 + FRAME;
  const n: P3 = [s.na, s.nb, 0];
  m.quad(at(f0, o, fy0), at(h.u0, o, fy0), at(h.u0, o, fy1), at(f0, o, fy1), n, trim, MAT_PLAIN);
  m.quad(at(h.u1, o, fy0), at(f1, o, fy0), at(f1, o, fy1), at(h.u1, o, fy1), n, trim, MAT_PLAIN);
  m.quad(at(h.u0, o, h.y1), at(h.u1, o, h.y1), at(h.u1, o, fy1), at(h.u0, o, fy1), n, trim, MAT_PLAIN);
  m.quad(at(f0, 0, fy0), at(f0, o, fy0), at(f0, o, fy1), at(f0, 0, fy1), [-s.ta, -s.tb, 0], trim, MAT_PLAIN);
  m.quad(at(f1, 0, fy0), at(f1, o, fy0), at(f1, o, fy1), at(f1, 0, fy1), [s.ta, s.tb, 0], trim, MAT_PLAIN);
  m.quad(at(f0, 0, fy1), at(f1, 0, fy1), at(f1, o, fy1), at(f0, o, fy1), [0, 0, 1], trim, MAT_PLAIN);
  if (h.door) {
    // Threshold, just above the pad.
    m.quad(at(h.u0, o, h.y0 + 0.02), at(h.u1, o, h.y0 + 0.02), at(h.u1, D, h.y0 + 0.02), at(h.u0, D, h.y0 + 0.02), [0, 0, 1], DECK, MAT_BOARDS);
    return;
  }
  m.quad(at(h.u0, o, h.y0), at(h.u1, o, h.y0), at(h.u1, D, h.y0), at(h.u0, D, h.y0), [0, 0, 1], trim, MAT_PLAIN);
  // Sill: a ledge under the frame.
  const s0 = f0 - 0.05;
  const s1 = f1 + 0.05;
  const sy0 = fy0 - 0.06;
  const so = -SILL_OUT;
  m.quad(at(s0, so, fy0), at(s1, so, fy0), at(s1, o, fy0), at(s0, o, fy0), [0, 0, 1], trim, MAT_PLAIN);
  m.quad(at(s0, so, sy0), at(s1, so, sy0), at(s1, so, fy0), at(s0, so, fy0), n, trim, MAT_PLAIN);
  m.quad(at(s0, so, sy0), at(s1, so, sy0), at(s1, 0, sy0), at(s0, 0, sy0), [0, 0, -1], trim, MAT_PLAIN);
  m.quad(at(s0, 0, sy0), at(s0, so, sy0), at(s0, so, fy0), at(s0, 0, fy0), [-s.ta, -s.tb, 0], trim, MAT_PLAIN);
  m.quad(at(s1, 0, sy0), at(s1, so, sy0), at(s1, so, fy0), at(s1, 0, fy0), [s.ta, s.tb, 0], trim, MAT_PLAIN);
  // Glass, with a random value per pane for the shader.
  const g = WALL / 2;
  m.tag = mix32(seedBits, Math.round(h.u0 * 100) * 7919 + Math.round(h.y0 * 100)) % INFO_NONE;
  m.quad(at(h.u0, g, h.y0), at(h.u1, g, h.y0), at(h.u1, g, h.y1), at(h.u0, g, h.y1), n, GLASS, MAT_GLASS);
  if (h.ground) m.quad(at(h.u0, g, h.y0), at(h.u1, g, h.y0), at(h.u1, g, h.y1), at(h.u0, g, h.y1), [-s.na, -s.nb, 0], GLASS, MAT_GLASS | MAT_INTERIOR);
  m.tag = null;
  // Glazing bars, just outside the glass.
  const gb = g - 0.015;
  for (let k = 1; k < h.cols; k++) {
    const u = h.u0 + ((h.u1 - h.u0) * k) / h.cols;
    m.quad(at(u - BAR / 2, gb, h.y0), at(u + BAR / 2, gb, h.y0), at(u + BAR / 2, gb, h.y1), at(u - BAR / 2, gb, h.y1), n, trim, MAT_PLAIN);
  }
  for (let k = 1; k < h.rows; k++) {
    const y = h.y0 + ((h.y1 - h.y0) * k) / h.rows;
    m.quad(at(h.u0, gb, y - BAR / 2), at(h.u1, gb, y - BAR / 2), at(h.u1, gb, y + BAR / 2), at(h.u0, gb, y + BAR / 2), n, trim, MAT_PLAIN);
  }
}

/** A board standing `out` m proud of a side's face: u0..u1, y0..y1, with its edges (`ends`: also the ends). */
function trimBoard(m: MeshBuilder, s: Side, u0: number, u1: number, y0: number, y1: number, out: number, c: Color, mat: number, ends: boolean): void {
  const at = (u: number, depth: number, y: number): P3 => sideAt(s, u, depth, y);
  const o = -out;
  m.quad(at(u0, o, y0), at(u1, o, y0), at(u1, o, y1), at(u0, o, y1), [s.na, s.nb, 0], c, mat);
  m.quad(at(u0, 0, y1), at(u1, 0, y1), at(u1, o, y1), at(u0, o, y1), [0, 0, 1], c, mat);
  m.quad(at(u0, 0, y0), at(u1, 0, y0), at(u1, o, y0), at(u0, o, y0), [0, 0, -1], c, mat);
  if (!ends) return;
  m.quad(at(u0, 0, y0), at(u0, o, y0), at(u0, o, y1), at(u0, 0, y1), [-s.ta, -s.tb, 0], c, mat);
  m.quad(at(u1, 0, y0), at(u1, o, y0), at(u1, o, y1), at(u1, 0, y1), [s.ta, s.tb, 0], c, mat);
}

/** Shutters beside a window, where they clear the side's other openings and its corners. */
function shutters(m: MeshBuilder, s: Side, h: Opening, all: readonly Opening[], c: Color): void {
  const w = (h.u1 - h.u0) / 2;
  const limit = (s.u1 - s.u0) / 2 - 0.25;
  for (const [a0, a1] of [
    [h.u0 - FRAME - 0.03 - w, h.u0 - FRAME - 0.03],
    [h.u1 + FRAME + 0.03, h.u1 + FRAME + 0.03 + w],
  ] as const) {
    if (a0 < -limit || a1 > limit) continue;
    const clash = all.some((o) => o !== h && o.y0 < h.y1 + FRAME && o.y1 > h.y0 - FRAME && o.u0 - FRAME - 0.05 < a1 && o.u1 + FRAME + 0.05 > a0);
    if (clash) continue;
    trimBoard(m, s, a0, a1, h.y0, h.y1, 0.07, c, MAT_SIDING, true);
  }
}

// --- Roofs --------------------------------------------------------------------

const EAVE = 0.55;
const RAKE = 0.35;
const FASCIA = 0.2;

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

/** Corner boards and storey bands stand this far out, m. */
const CORNER = 0.16;
const BAND_OUT = 0.035;

function building(m: MeshBuilder, b: Building): void {
  m.frame(b);
  m.floor = b.floor;
  m.seed = (mix32(b.variant, 0x51ed) % 255) - 127;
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
  const boarded = L.wallMat === MAT_SIDING || L.wallMat === MAT_BOARDS;
  const all = sides(b);
  all.forEach((s, k) => {
    const holes = openings(b, k, s);
    m.edge = { ta: s.ta, tb: s.tb, lo: s.u0, hi: s.u1 };
    face(m, s, 0, 1, s.u0, s.u1, holes, bands);
    // Corner boards on clad walls, a little past the corner so neighbours meet.
    if (boarded) {
      trimBoard(m, s, s.u0 - BAND_OUT, s.u0 + CORNER, F + PLINTH_TOP, wallTop, BAND_OUT - 0.005, L.trim, MAT_PLAIN, true);
      trimBoard(m, s, s.u1 - CORNER, s.u1 + BAND_OUT, F + PLINTH_TOP, wallTop, BAND_OUT - 0.005, L.trim, MAT_PLAIN, true);
    }
    // A band at each floor line.
    for (let st = 1; st < b.storeys; st++) {
      const y = F + st * sh;
      trimBoard(m, s, s.u0 - BAND_OUT, s.u1 + BAND_OUT, y - 0.09, y + 0.09, BAND_OUT, L.trim, MAT_PLAIN, true);
    }
    m.edge = null;
    // Inner faces of the ground floor; the side walls run between the front and back walls.
    face(m, s, W, -1, s.u0 + W, s.u1 - W, holes.filter((h) => h.ground), inner);
    for (const h of holes) {
      reveal(m, s, h, L.trim, b.variant);
      if (L.shutters && !h.door) shutters(m, s, h, holes, L.shutters);
    }
    if (k === FRONT) front(m, b, s, L);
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
  if (b.kind === 'shop' || b.kind === 'store' || b.kind === 'gas') cornice(m, b, L, top + 0.6);
  if (L.chimney) chimney(m, b, top);
  if (b.porch > 0) porch(m, b, L);
  if (b.kind === 'church') steeple(m, b, L, top);
}

/** The front's door leaf (open), step, and a shop front's sign band and awning. */
function front(m: MeshBuilder, b: Building, s: Side, L: Look): void {
  const F = b.floor;
  const d = b.door;
  const h = mix32(b.variant, 0x2545f491);
  if (b.kind === 'barn') {
    // Sliding doors, pushed aside along their track.
    const w = d.width / 2;
    for (const e of [-1, 1]) {
      const u0 = e < 0 ? d.offset - d.width / 2 - w - 0.02 : d.offset + d.width / 2 + 0.02;
      trimBoard(m, s, u0, u0 + w, F + 0.02, F + d.height + 0.06, 0.13, L.wall, MAT_BOARDS, true);
    }
    trimBoard(m, s, d.offset - d.width * 1.05 - 0.05, d.offset + d.width * 1.05 + 0.05, F + d.height + 0.08, F + d.height + 0.2, 0.15, [70, 70, 72], MAT_METAL, true);
  } else {
    // A leaf swung open into the room, 75–110° from closed.
    const hinge = (h & 1) === 0 ? 1 : -1;
    const angle = ((75 + ((h >>> 1) % 36)) * Math.PI) / 180;
    const ha = b.ha - WALL;
    const hbp = d.offset + hinge * (d.width / 2 - 0.04);
    const da = -Math.sin(angle);
    const db = -hinge * Math.cos(angle);
    leaf(m, ha - 0.03, hbp, da, db, d.width - 0.06, 0.045, F + 0.03, F + d.height - 0.03, L.door, MAT_PLAIN | MAT_INTERIOR);
    if (b.porch === 0) {
      const wide = b.kind === 'church' || b.kind === 'store' || b.kind === 'school' ? 0.8 : 0.35;
      const depth = b.kind === 'church' ? 1.4 : 0.9;
      m.box(b.ha, b.ha + depth, d.offset - d.width / 2 - wide, d.offset + d.width / 2 + wide, F - 0.25, F + 0.07, CONCRETE, MAT_PLAIN);
    }
  }
  if (b.kind !== 'shop' && b.kind !== 'store' && b.kind !== 'gas') return;
  // Sign band over the ground floor, with a darker panel for the lettering.
  const sh = b.storeyHeight;
  const u0 = s.u0 + 0.35;
  const u1 = s.u1 - 0.35;
  const y0 = F + sh - 0.75;
  const y1 = F + sh - 0.15;
  // The sign keeps apart from the wall's colour.
  const lum = (c: Color): number => c[0] + c[1] + c[2];
  const sign: Color = Math.abs(lum(L.sign) - lum(L.wall)) < 150 ? (lum(L.wall) > 380 ? faded(pick(SIGN, h >>> 3 & 1 ? 0 : 1)) : [214, 202, 168]) : L.sign;
  trimBoard(m, s, u0, u1, y0, y1, 0.08, sign, MAT_PLAIN, true);
  // Lettering: a row of letter blocks in a contrasting colour, some words apart.
  const ink: Color = lum(sign) < 330 ? [222, 214, 196] : [34, 32, 30];
  const span = (u1 - u0) * (0.45 + (0.3 * ((h >>> 8) % 100)) / 100);
  const lc = (u0 + u1) / 2 + ((((h >>> 16) % 100) / 100 - 0.5) * (u1 - u0 - span)) / 2;
  const letter = 0.24;
  const n = Math.max(2, Math.floor(span / (letter + 0.08)));
  let u = lc - (n * (letter + 0.08)) / 2;
  for (let k = 0; k < n; k++) {
    const wide = letter * (0.7 + 0.5 * ((mix32(h, k) & 255) / 255));
    if ((mix32(h, k + 100) & 7) !== 0 || k === 0) trimBoard(m, s, u, u + wide, y0 + 0.17, y1 - 0.17, 0.09, ink, MAT_PLAIN, false);
    u += wide + 0.08;
  }
  if (L.awning) awning(m, s, u0 + 0.05, u1 - 0.05, F + 2.62, 1.3, L.awning);
}

/** A thin box from (a, b) along unit (da, db) for `length`, `thick` across, y0..y1 (an open door). */
function leaf(m: MeshBuilder, a: number, b: number, da: number, db: number, length: number, thick: number, y0: number, y1: number, c: Color, mat: number): void {
  const na = -db;
  const nb = da;
  const t = thick / 2;
  const p = (u: number, v: number, y: number): P3 => [a + da * u + na * v, b + db * u + nb * v, y];
  m.quad(p(0, t, y0), p(length, t, y0), p(length, t, y1), p(0, t, y1), [na, nb, 0], c, mat);
  m.quad(p(0, -t, y0), p(length, -t, y0), p(length, -t, y1), p(0, -t, y1), [-na, -nb, 0], c, mat);
  m.quad(p(length, -t, y0), p(length, t, y0), p(length, t, y1), p(length, -t, y1), [da, db, 0], c, mat);
  m.quad(p(0, -t, y1), p(length, -t, y1), p(length, t, y1), p(0, t, y1), [0, 0, 1], c, mat);
}

/** A canvas awning sloping out and down from the wall at y, `out` m deep. */
function awning(m: MeshBuilder, s: Side, u0: number, u1: number, y: number, out: number, c: Color): void {
  const at = (u: number, depth: number, yy: number): P3 => sideAt(s, u, depth, yy);
  const drop = 0.4;
  const yf = y - drop;
  const n: P3 = [s.na * drop, s.nb * drop, out];
  m.quad(at(u0, 0, y), at(u1, 0, y), at(u1, -out, yf), at(u0, -out, yf), n, c, MAT_PLAIN);
  m.quad(at(u0, 0, y - 0.03), at(u1, 0, y - 0.03), at(u1, -out, yf - 0.03), at(u0, -out, yf - 0.03), [-n[0], -n[1], -n[2]], faded(c, 0.4), MAT_PLAIN);
  // Valance along the front edge, and the two ends.
  m.quad(at(u0, -out, yf - 0.28), at(u1, -out, yf - 0.28), at(u1, -out, yf), at(u0, -out, yf), [s.na, s.nb, 0], c, MAT_PLAIN);
  m.quad(at(u0, -out, yf - 0.28), at(u1, -out, yf - 0.28), at(u1, -out, yf), at(u0, -out, yf), [-s.na, -s.nb, 0], faded(c, 0.4), MAT_PLAIN);
  for (const [u, sign] of [
    [u0, -1],
    [u1, 1],
  ] as const) {
    m.poly([at(u, 0, y), at(u, -out, yf), at(u, -out, yf - 0.28), at(u, 0, y - 0.03)], [s.ta * sign, s.tb * sign, 0], c, MAT_PLAIN);
  }
}

/** A cornice around a flat roof's parapet: front and back across the corners, the sides between them. */
function cornice(m: MeshBuilder, b: Building, L: Look, cap: number): void {
  const o = 0.22;
  const y0 = cap - 0.32;
  const y1 = cap + 0.04;
  const { ha, hb } = b;
  m.box(ha - 0.02, ha + o, -hb - o, hb + o, y0, y1, L.trim, MAT_PLAIN, true);
  m.box(-ha - o, -ha + 0.02, -hb - o, hb + o, y0, y1, L.trim, MAT_PLAIN, true);
  m.box(-ha + 0.02, ha - 0.02, hb - 0.02, hb + o, y0, y1, L.trim, MAT_PLAIN, true);
  m.box(-ha + 0.02, ha - 0.02, -hb - o, -hb + 0.02, y0, y1, L.trim, MAT_PLAIN, true);
}

/** A brick chimney through the ridge, near one end. */
function chimney(m: MeshBuilder, b: Building, top: number): void {
  const f = roofFrame(b);
  const h = mix32(b.variant, 0x68e31da4);
  const end = (h & 1) === 0 ? 1 : -1;
  const reach = b.roof === 'hip' ? Math.max(0, f.P - f.Q) : 0.55 * f.P;
  const p = end * Math.min(0.55 * f.P, reach);
  const q = ((h >>> 1) & 1) === 0 ? 0 : 0.35 * f.Q;
  const ridge = top + roofRise(b);
  const y1 = ridge + 0.9;
  const [a0, a1, b0, b1] = f.alongA ? [p - 0.35, p + 0.35, q - 0.3, q + 0.3] : [q - 0.3, q + 0.3, p - 0.35, p + 0.35];
  const brick = faded(pick(BRICK, h >>> 3), 0.2);
  m.box(a0, a1, b0, b1, top, y1, brick, MAT_BRICK);
  m.box(a0 - 0.06, a1 + 0.06, b0 - 0.06, b1 + 0.06, y1, y1 + 0.12, [80, 78, 74], MAT_PLAIN, true);
}

function porch(m: MeshBuilder, b: Building, L: Look): void {
  const F = b.floor;
  const a0 = b.ha;
  const a1 = b.ha + b.porch;
  const hb = b.hb;
  const deck = F + 0.1;
  m.box(a0, a1, -hb, hb, F - 0.3, deck, DECK, MAT_BOARDS);
  // Under the main roof's eave on one-storey houses.
  const top = F + b.storeys * b.storeyHeight;
  const attach = b.storeys > 1 ? F + b.storeyHeight - 0.05 : Math.min(top - 0.5, top - b.roofPitch * EAVE - 0.05);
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
  m.floor = s.base;
  m.seed = (mix32(Math.round(s.x * 10) ^ Math.imul(Math.round(s.z * 10), 0x27d4eb2d), 0x51ed) % 255) - 127;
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
