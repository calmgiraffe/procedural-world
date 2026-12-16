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
 * building's packed look bits, see `lookBits`); colour (sRGB bytes; alpha = material id, +128
 * for interior surfaces, which see little of the sky); and info (uint16 × 4,
 * see INFO_*) for the shader's weathering and patterns. Faces are flat (no
 * shared vertices).
 *
 * Pure module (no three).
 */
import { BIOME_DESERT, BIOME_MESA } from '../biomes/biomes.ts';
import { CHUNK_SIZE } from '../config.ts';
import { type Building, type Furniture, WALL } from '../world/buildings.ts';
import { type DecayLevel, type RoofHole, type WindowState, WINDOW_BOARDED, WINDOW_INTACT, WINDOW_MISSING, decayLevel, roofHoles, windowState } from '../world/decay.ts';
import { localA, localB, type Rect, worldX, worldZ } from '../world/geometry.ts';
import { FRONT, type Opening, type Side, openings, porchPosts, sides } from '../world/openings.ts';
import type { Prop } from '../world/props.ts';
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
  /** Opaque triangles first, then from `glassStart` the see-through (ground-floor) glass. */
  indices: Uint32Array;
  glassStart: number;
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
  private readonly glassIdx: number[] = [];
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
  /** Look bits of the current building or prop (see `lookBits`). */
  seed = 0;
  /** Ground tilt of the current prop: y rises this much per m along local a and b. */
  tiltA = 0;
  tiltB = 0;
  /** While drawing an outer wall: the wall's direction and its corners, in local coordinates. */
  edge: { ta: number; tb: number; lo: number; hi: number } | null = null;
  /** While drawing a glass pane: its random value (0..65534). */
  tag: number | null = null;
  /** While drawing see-through glass: its triangles go to the transparent range. */
  seeThrough = false;

  constructor(ox: number, oz: number) {
    this.ox = ox;
    this.oz = oz;
  }

  frame(r: Rect): void {
    this.fx = r.x - this.ox;
    this.fz = r.z - this.oz;
    this.ax = r.ax;
    this.az = r.az;
    this.tiltA = 0;
    this.tiltB = 0;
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
    const wy: number[] = [];
    for (const q of p) {
      wx.push(this.fx + q[0] * ax - q[1] * az);
      wz.push(this.fz + q[0] * az + q[1] * ax);
      wy.push(q[2] + this.tiltA * q[0] + this.tiltB * q[1]);
    }
    // Geometric normal of the first triangle (counter-clockwise faces front).
    const e1x = (wx[1] ?? 0) - (wx[0] ?? 0);
    const e1y = (wy[1] ?? 0) - (wy[0] ?? 0);
    const e1z = (wz[1] ?? 0) - (wz[0] ?? 0);
    const e2x = (wx[2] ?? 0) - (wx[0] ?? 0);
    const e2y = (wy[2] ?? 0) - (wy[0] ?? 0);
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
      const y = wy[k] ?? q[2];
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
    const idx = this.seeThrough ? this.glassIdx : this.idx;
    for (let k = 1; k < m - 1; k++) {
      if (flip) idx.push(base, base + k + 1, base + k);
      else idx.push(base, base + k, base + k + 1);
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
      indices: new Uint32Array(this.idx.concat(this.glassIdx)),
      glassStart: this.idx.length,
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

const ATTIC: Color = [92, 74, 58];
const RAFTER: Color = [104, 82, 60];
const PLANK: Color = [132, 112, 86];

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

/** Biome tint of a site (stage D4): 0 none, 1 sun-bleached (desert and mesa). Moss was tried and dropped. */
export type Tint = 0 | 1;

export function biomeTint(biome: number): Tint {
  return biome === BIOME_DESERT || biome === BIOME_MESA ? 1 : 0;
}

/** The normal's w byte: bits 0–3 a pattern seed, 4–5 the decay level (read by building.frag.glsl). */
export function lookBits(seed: number, decay: number): number {
  return (seed & 15) | ((decay & 3) << 4);
}

/** Sun-bleached: much of the colour gone, towards a pale warm grey. */
function bleached(c: Color, k = 0.5): Color {
  const l = 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];
  const t: Color = [Math.min(255, l * 0.9 + 52), Math.min(255, l * 0.86 + 48), Math.min(255, l * 0.8 + 40)];
  return [Math.round(c[0] + (t[0] - c[0]) * k), Math.round(c[1] + (t[1] - c[1]) * k), Math.round(c[2] + (t[2] - c[2]) * k)];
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
function look(b: Building, tint: Tint = 0): Look {
  const base = baseLook(b);
  const h = mix32(b.variant, 0x9e3779b9);
  const homely = b.kind === 'house' || b.kind === 'cottage' || b.kind === 'farmhouse';
  // Worse kept buildings have more faded paint.
  const worn = 0.06 * decayLevel(b);
  const L: Look = {
    ...base,
    wall: faded(base.wall, 0.15 + worn),
    roof: faded(base.roof, 0.1 + worn),
    trim: faded(base.trim, 0.05 + worn),
    shutters: homely && (h & 3) !== 0 ? faded(pick(SHUTTER, h >>> 2), 0.05 + worn) : null,
    door: faded(pick(DOOR, h >>> 5), 0.05 + worn),
    sign: faded(pick(SIGN, h >>> 8), 0.05 + worn),
    awning: b.kind === 'shop' && ((h >>> 11) & 1) === 1 ? faded(pick(AWNING, h >>> 12), 0.05 + worn) : null,
    chimney: (homely || b.kind === 'cabin') && b.roof !== 'flat' && ((h >>> 14) & 3) !== 0,
  };
  if (tint !== 1) return L;
  return {
    ...L,
    wall: bleached(L.wall),
    roof: bleached(L.roof, 0.4),
    trim: bleached(L.trim, 0.3),
    shutters: L.shutters ? bleached(L.shutters, 0.35) : null,
    door: bleached(L.door, 0.35),
    sign: bleached(L.sign, 0.3),
    awning: L.awning ? bleached(L.awning, 0.4) : null,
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

// --- Openings (layout in world/openings.ts) ------------------------------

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
function reveal(m: MeshBuilder, s: Side, h: Opening, trim: Color, seedBits: number, state: WindowState = WINDOW_INTACT): void {
  const at = (u: number, depth: number, y: number): P3 => sideAt(s, u, depth, y);
  // A missing upper window shows a dark room: its reveal runs through the wall to a dark backing.
  const D = h.ground || state === WINDOW_MISSING ? WALL : WALL / 2;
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
  if (state === WINDOW_MISSING) {
    if (!h.ground) m.quad(at(h.u0, D, h.y0), at(h.u1, D, h.y0), at(h.u1, D, h.y1), at(h.u0, D, h.y1), n, DARK, MAT_PLAIN | MAT_INTERIOR);
    return;
  }
  // Glass, with a random value per pane for the shader.
  const g = WALL / 2;
  m.tag = mix32(seedBits, Math.round(h.u0 * 100) * 7919 + Math.round(h.y0 * 100)) % INFO_NONE;
  // Ground-floor panes are see-through (there is a room behind them); upper
  // floors are sealed, so their glass stays opaque.
  m.seeThrough = h.ground;
  m.quad(at(h.u0, g, h.y0), at(h.u1, g, h.y0), at(h.u1, g, h.y1), at(h.u0, g, h.y1), n, GLASS, MAT_GLASS);
  if (h.ground) m.quad(at(h.u0, g, h.y0), at(h.u1, g, h.y0), at(h.u1, g, h.y1), at(h.u0, g, h.y1), [-s.na, -s.nb, 0], GLASS, MAT_GLASS | MAT_INTERIOR);
  m.tag = null;
  m.seeThrough = false;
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
  if (state === WINDOW_BOARDED) boards(m, s, h, seedBits);
}

/** Planks nailed across a window, a little askew, proud of its frame. */
function boards(m: MeshBuilder, s: Side, h: Opening, seedBits: number): void {
  const hh = mix32(seedBits, Math.round(h.u0 * 100) * 31 + Math.round(h.y0 * 100) + 0x6b43);
  const n = Math.max(2, Math.round((h.y1 - h.y0) / 0.42));
  const w = 0.16;
  const out = FRAME_OUT + 0.03;
  for (let k = 0; k < n; k++) {
    const yc = h.y0 + ((h.y1 - h.y0) * (k + 0.5)) / n;
    const skew = ((((hh >>> (k * 4)) & 15) / 15) - 0.5) * 0.24;
    const c = faded(PLANK, (((hh >>> (k * 3 + 1)) & 7) / 7) * 0.4);
    const u0 = h.u0 - FRAME - 0.06;
    const u1 = h.u1 + FRAME + 0.06;
    const ya = yc - skew;
    const yb = yc + skew;
    const p = (u: number, y: number, o: number): P3 => sideAt(s, u, -o, y);
    m.quad(p(u0, ya - w / 2, out), p(u1, yb - w / 2, out), p(u1, yb + w / 2, out), p(u0, ya + w / 2, out), [s.na, s.nb, 0], c, MAT_BOARDS);
    m.quad(p(u0, ya + w / 2, 0.02), p(u1, yb + w / 2, 0.02), p(u1, yb + w / 2, out), p(u0, ya + w / 2, out), [0, 0, 1], c, MAT_BOARDS);
    m.quad(p(u0, ya - w / 2, 0.02), p(u1, yb - w / 2, 0.02), p(u1, yb - w / 2, out), p(u0, ya - w / 2, out), [0, 0, -1], c, MAT_BOARDS);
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

/**
 * A sloped roof plane between two edges (p0..p1 at q0, y0) and (p2..p3 at
 * q1, y1), with its underside: soffit colour up to `inner` (a fraction from
 * the first edge, where the wall line is), attic boards beyond it (−1: all
 * soffit). `holes` (fractions along p and from the first edge) are left open,
 * with rafters across them.
 */
function slab(
  m: MeshBuilder,
  f: RoofFrame,
  e0: [number, number, number, number],
  e1: [number, number, number, number],
  top: Color,
  under: Color,
  mat: number,
  holes: readonly RoofHole[] = [],
  inner = -1,
): void {
  // e = [pStart, pEnd, q, y]
  const at = (pf: number, t: number): P3 => {
    const pa = e0[0] + (e0[1] - e0[0]) * pf;
    const pb = e1[0] + (e1[1] - e1[0]) * pf;
    return rp(f, pa + (pb - pa) * t, e0[2] + (e1[2] - e0[2]) * t, e0[3] + (e1[3] - e0[3]) * t);
  };
  const dq = e1[2] - e0[2];
  const dy = e1[3] - e0[3];
  // Upward normal of the plane in (p, q, y): perpendicular to (0, dq, dy).
  const s = dq > 0 ? 1 : -1;
  const n = rn(f, 0, -dy * s, Math.abs(dq));
  const nd = rn(f, 0, dy * s, -Math.abs(dq));
  const piece = (p0: number, p1: number, t0: number, t1: number): void => {
    m.quad(at(p0, t0), at(p1, t0), at(p1, t1), at(p0, t1), n, top, mat);
    const cut = inner < 0 ? t1 : Math.max(t0, Math.min(t1, inner));
    if (cut > t0) m.quad(at(p0, t0), at(p1, t0), at(p1, cut), at(p0, cut), nd, under, MAT_PLAIN);
    if (t1 > cut) m.quad(at(p0, cut), at(p1, cut), at(p1, t1), at(p0, t1), nd, ATTIC, MAT_BOARDS | MAT_INTERIOR);
  };
  if (holes.length === 0) {
    piece(0, 1, 0, 1);
    return;
  }
  const ps = [0, 1];
  for (const h of holes) ps.push(h.p0, h.p1);
  ps.sort((p, q) => p - q);
  for (let k = 0; k + 1 < ps.length; k++) {
    const p0 = ps[k] ?? 0;
    const p1 = ps[k + 1] ?? 1;
    if (p1 - p0 < 1e-4) continue;
    const mid = (p0 + p1) / 2;
    let t = 0;
    for (const h of holes.filter((o) => o.p0 < mid && mid < o.p1).sort((a, b) => a.t0 - b.t0)) {
      if (h.t0 > t) piece(p0, p1, t, h.t0);
      t = Math.max(t, h.t1);
    }
    if (t < 1) piece(p0, p1, t, 1);
  }
  // A few rafters left across the holes, wide enough apart to drop between.
  const len = Math.abs(e0[1] - e0[0]);
  const l = Math.hypot(dq, dy) || 1;
  const down: P3 = rn(f, 0, (dy * s * 0.1) / l, (-Math.abs(dq) * 0.1) / l);
  const sink = (p: P3): P3 => [p[0] + down[0], p[1] + down[1], p[2] + down[2]];
  for (const h of holes) {
    const count = Math.floor(((h.p1 - h.p0) * len) / 1.5);
    for (let k = 0; k < count; k++) {
      const pf = h.p0 + ((h.p1 - h.p0) * (k + 0.5)) / count;
      beam(m, sink(at(pf, Math.max(0, h.t0 - 0.05))), sink(at(pf, Math.min(1, h.t1 + 0.05))), 0.08, 0.14, RAFTER, MAT_BOARDS);
    }
  }
}

/**
 * A beam from local point p to q: `w` wide (horizontally, across it) and `h`
 * tall, without end caps.
 */
function beam(m: MeshBuilder, p: P3, q: P3, w: number, h: number, c: Color, mat: number): void {
  const da = q[0] - p[0];
  const db = q[1] - p[1];
  const hl = Math.hypot(da, db);
  const sa = hl > 1e-6 ? -db / hl : 0;
  const sb = hl > 1e-6 ? da / hl : 1;
  const at = (o: P3, u: number, v: number): P3 => [o[0] + sa * u * w * 0.5, o[1] + sb * u * w * 0.5, o[2] + v * h * 0.5];
  m.quad(at(p, -1, 1), at(q, -1, 1), at(q, 1, 1), at(p, 1, 1), [0, 0, 1], c, mat);
  m.quad(at(p, -1, -1), at(q, -1, -1), at(q, 1, -1), at(p, 1, -1), [0, 0, -1], c, mat);
  m.quad(at(p, 1, -1), at(q, 1, -1), at(q, 1, 1), at(p, 1, 1), [sa, sb, 0], c, mat);
  m.quad(at(p, -1, -1), at(q, -1, -1), at(q, -1, 1), at(p, -1, 1), [-sa, -sb, 0], c, mat);
}

/** A face's roof holes as fractions of its slab, kept inside the walls (in p) and above them (from t0, the wall line). */
function slabHoles(b: Building, face: number, t0: number): RoofHole[] {
  const f = roofFrame(b);
  const inset = (f.P - 0.4) / (f.P + RAKE);
  return roofHoles(b, face).map((h) => ({
    p0: 0.5 + (h.p0 - 0.5) * inset,
    p1: 0.5 + (h.p1 - 0.5) * inset,
    t0: t0 + (1 - t0) * h.t0,
    t1: t0 + (1 - t0) * h.t1,
  }));
}

/**
 * Where the roof holes are, seen from above, as [p0, p1, q0, q1] in the roof
 * frame and clipped to the room: the attic floor and the ceiling are open
 * there, so a player can drop through into the room.
 */
function openingsBelow(b: Building): [number, number, number, number][] {
  if (!holed(b)) return [];
  const f = roofFrame(b);
  const P = f.P + RAKE;
  const g = b.roof === 'gambrel' ? gambrel(f) : null;
  // The slab with the holes: from q = Q0 (t = 0) up to the ridge (t = 1).
  const Q0 = g ? g.knuckle : f.Q + EAVE;
  const t0 = g ? 0 : EAVE / (f.Q + EAVE);
  const Qi = f.Q - WALL;
  const Pi = f.P - WALL;
  const out: [number, number, number, number][] = [];
  for (const face of [0, 1]) {
    const s = face === 1 ? 1 : -1;
    for (const h of slabHoles(b, face, t0)) {
      const p0 = Math.max(-Pi, -P + 2 * P * h.p0);
      const p1 = Math.min(Pi, -P + 2 * P * h.p1);
      const qa = s * Q0 * (1 - h.t0);
      const qb = s * Q0 * (1 - h.t1);
      const q0 = Math.max(-Qi, Math.min(qa, qb));
      const q1 = Math.min(Qi, Math.max(qa, qb));
      if (p1 - p0 > 0.3 && q1 - q0 > 0.3) out.push([p0, p1, q0, q1]);
    }
  }
  return out;
}

/** A level rectangle in the roof frame at height y, facing n, with rectangular holes. */
function holedPlane(m: MeshBuilder, f: RoofFrame, P0: number, P1: number, Q0: number, Q1: number, y: number, holes: readonly [number, number, number, number][], n: P3, c: Color, mat: number): void {
  const ps = [P0, P1];
  for (const h of holes) ps.push(Math.max(P0, Math.min(P1, h[0])), Math.max(P0, Math.min(P1, h[1])));
  ps.sort((a, b) => a - b);
  const piece = (pa: number, pb: number, qa: number, qb: number): void => m.quad(rp(f, pa, qa, y), rp(f, pb, qa, y), rp(f, pb, qb, y), rp(f, pa, qb, y), n, c, mat);
  for (let k = 0; k + 1 < ps.length; k++) {
    const pa = ps[k] ?? P0;
    const pb = ps[k + 1] ?? P1;
    if (pb - pa < 1e-4) continue;
    const mid = (pa + pb) / 2;
    let q = Q0;
    for (const h of holes.filter((o) => o[0] < mid && mid < o[1]).sort((a, b) => a[2] - b[2])) {
      if (h[2] > q) piece(pa, pb, q, Math.min(h[2], Q1));
      q = Math.max(q, h[3]);
    }
    if (q < Q1) piece(pa, pb, q, Q1);
  }
}

/** True if the roof has holes (decayed gable and gambrel roofs). */
function holed(b: Building): boolean {
  return (b.roof === 'gable' || b.roof === 'gambrel') && b.kind !== 'church' && roofHoles(b, 0).length + roofHoles(b, 1).length > 0;
}

function roofs(m: MeshBuilder, b: Building, L: Look, top: number): void {
  const f = roofFrame(b);
  const soffit = L.trim;
  const P = f.P + RAKE;
  if (b.roof === 'flat') {
    flatRoof(m, b, L, top);
    return;
  }
  const open = holed(b);
  const holesOf = (face: number, t0: number): RoofHole[] => (open ? slabHoles(b, face, t0) : []);
  if (open) attic(m, b, top);
  if (b.roof === 'gable') {
    const Q = f.Q + EAVE;
    const eave = top - b.roofPitch * EAVE;
    const ridge = top + b.roofPitch * f.Q;
    for (const s of [-1, 1]) {
      const tw = EAVE / Q;
      slab(m, f, [-P, P, s * Q, eave], [-P, P, 0, ridge], L.roof, soffit, L.roofMat, holesOf(s > 0 ? 1 : 0, tw), open ? tw : -1);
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
    slab(m, f, [-P, P, s * Q, eave], [-P, P, s * g.knuckle, knee], L.roof, soffit, L.roofMat, [], open ? EAVE / (Q - g.knuckle) : -1);
    slab(m, f, [-P, P, s * g.knuckle, knee], [-P, P, 0, ridge], L.roof, soffit, L.roofMat, holesOf(s > 0 ? 1 : 0, 0), open ? 0 : -1);
    m.quad(rp(f, -P, s * Q, eave - FASCIA), rp(f, P, s * Q, eave - FASCIA), rp(f, P, s * Q, eave), rp(f, -P, s * Q, eave), rn(f, 0, s, 0), soffit, MAT_PLAIN);
  }
  for (const e of [-1, 1]) {
    const p = e * f.P;
    m.quad(rp(f, p, -f.Q, top), rp(f, p, f.Q, top), rp(f, p, g.knuckle, knee), rp(f, p, -g.knuckle, knee), rn(f, e, 0, 0), L.wall, L.wallMat);
    m.poly([rp(f, p, -g.knuckle, knee), rp(f, p, g.knuckle, knee), rp(f, p, 0, ridge)], rn(f, e, 0, 0), L.wall, L.wallMat);
  }
}

/**
 * Inside the roof, seen through its holes: boards over the top storey, the
 * inner faces of the end walls, and low knee walls where the slopes meet the
 * floor.
 */
function attic(m: MeshBuilder, b: Building, top: number): void {
  const f = roofFrame(b);
  const W = WALL;
  const mat = MAT_BOARDS | MAT_INTERIOR;
  const Pi = f.P - W;
  const Qi = f.Q - W;
  holedPlane(m, f, -Pi, Pi, -Qi, Qi, top + 0.01, openingsBelow(b), [0, 0, 1], ATTIC, mat);
  const g = b.roof === 'gambrel' ? gambrel(f) : null;
  const knee = g ? g.low * W * 0.9 : b.roofPitch * W * 0.9;
  for (const s of [-1, 1]) {
    m.quad(rp(f, -Pi, s * Qi, top), rp(f, Pi, s * Qi, top), rp(f, Pi, s * Qi, top + knee), rp(f, -Pi, s * Qi, top + knee), rn(f, 0, -s, 0), ATTIC, mat);
  }
  for (const e of [-1, 1]) {
    const p = e * Pi;
    const n = rn(f, -e, 0, 0);
    if (g) {
      const kq = g.knuckle - W * 0.5;
      m.quad(rp(f, p, -Qi, top), rp(f, p, Qi, top), rp(f, p, kq, top + g.kneeY - 0.1), rp(f, p, -kq, top + g.kneeY - 0.1), n, PLASTER, mat);
      m.poly([rp(f, p, -kq, top + g.kneeY - 0.1), rp(f, p, kq, top + g.kneeY - 0.1), rp(f, p, 0, top + g.ridge - 0.15)], n, PLASTER, mat);
    } else {
      m.poly([rp(f, p, -Qi, top), rp(f, p, Qi, top), rp(f, p, 0, top + b.roofPitch * f.Q - 0.15)], n, PLASTER, mat);
    }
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

function building(m: MeshBuilder, b: Building, tint: Tint): void {
  m.frame(b);
  m.floor = b.floor;
  const level: DecayLevel = decayLevel(b);
  m.seed = lookBits(mix32(b.variant, 0x51ed), level);
  const L = look(b, tint);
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
      const state = h.door ? WINDOW_INTACT : windowState(b, h.window);
      reveal(m, s, h, L.trim, b.variant, state);
      // Damaged buildings have lost some shutters.
      const lost = level >= 2 && (mix32(b.variant, h.window * 31 + 7) & 3) === 0;
      if (L.shutters && !h.door && !lost && state !== WINDOW_BOARDED) shutters(m, s, h, holes, L.shutters);
    }
    if (k === FRONT) front(m, b, s, L);
  });
  // Floor and ceiling of the ground floor.
  const a0 = -b.ha + W;
  const a1 = b.ha - W;
  const b0 = -b.hb + W;
  const b1 = b.hb - W;
  m.quad([a0, b0, F + 0.02], [a1, b0, F + 0.02], [a1, b1, F + 0.02], [a0, b1, F + 0.02], [0, 0, 1], FLOOR, MAT_BOARDS | MAT_INTERIOR);
  const below = openingsBelow(b);
  if (below.length > 0) {
    const f = roofFrame(b);
    holedPlane(m, f, -f.P + W, f.P - W, -f.Q + W, f.Q - W, F + sh, below, [0, 0, -1], CEILING, MAT_PLAIN | MAT_INTERIOR);
  } else {
    m.quad([a0, b0, F + sh], [a1, b0, F + sh], [a1, b1, F + sh], [a0, b1, F + sh], [0, 0, -1], CEILING, MAT_PLAIN | MAT_INTERIOR);
  }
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
    // A leaf swung open into the room, 75–110° from closed; ruins have lost theirs.
    if (decayLevel(b) < 3 || ((h >>> 9) & 1) === 0) {
      const hinge = (h & 1) === 0 ? 1 : -1;
      const angle = ((75 + ((h >>> 1) % 36)) * Math.PI) / 180;
      const ha = b.ha - WALL;
      const hbp = d.offset + hinge * (d.width / 2 - 0.04);
      const da = -Math.sin(angle);
      const db = -hinge * Math.cos(angle);
      leaf(m, ha - 0.03, hbp, da, db, d.width - 0.06, 0.045, F + 0.03, F + d.height - 0.03, L.door, MAT_PLAIN | MAT_INTERIOR);
    }
    steps(m, b, d, F);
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

/** The concrete step before a door without a porch. */
function steps(m: MeshBuilder, b: Building, d: Building['door'], F: number): void {
  if (b.porch > 0) return;
  const wide = b.kind === 'church' || b.kind === 'store' || b.kind === 'school' ? 0.8 : 0.35;
  const depth = b.kind === 'church' ? 1.4 : 0.9;
  m.box(b.ha, b.ha + depth, d.offset - d.width / 2 - wide, d.offset + d.width / 2 + wide, F - 0.25, F + 0.07, CONCRETE, MAT_PLAIN);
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
  for (const [p0, p1, q0, q1] of porchPosts(b)) m.box(p0, p1, q0, q1, deck, front, L.trim, MAT_PLAIN);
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
  m.seed = lookBits(mix32(Math.round(s.x * 10) ^ Math.imul(Math.round(s.z * 10), 0x27d4eb2d), 0x51ed), 0);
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

// --- Props (world/props.ts) --------------------------------------------------

/** Ground height at a world point (the chunk's drawn terrain). */
export type GroundSampler = (x: number, z: number) => number;

const CAR_PAINT: readonly Color[] = [
  [150, 58, 48],
  [64, 92, 120],
  [196, 180, 140],
  [78, 104, 78],
  [170, 150, 96],
  [112, 110, 106],
  [214, 210, 198],
];
const RUST: Color = [112, 62, 40];
const TYRE: Color = [32, 31, 30];
const CAR_GLASS: Color = [30, 38, 44];
const POLE: Color = [96, 78, 60];
const WIRE: Color = [28, 28, 30];
const PICKET: Color = [222, 218, 204];
const RAIL: Color = [128, 108, 84];

function mixColor(a: Color, b: Color, t: number): Color {
  return [Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)];
}

/** A rusting car on its wheels: body, cabin with windows, bumpers. Local a points to its front. */
function car(m: MeshBuilder, p: Prop, tint: Tint): void {
  m.tiltA = p.tiltA;
  m.tiltB = p.tiltB;
  const y = p.base;
  const h = p.seed;
  let paint = mixColor(faded(pick(CAR_PAINT, h), 0.25), RUST, p.wear * 0.75);
  if (tint === 1) paint = bleached(paint, 0.4);
  // Flat tyres on some: the body sits lower on that side.
  const flat = ((h >>> 8) & 3) === 0 ? 0.12 : 0;
  for (const [wa, wb] of [[1.38, 0.74], [1.38, -0.74], [-1.38, 0.74], [-1.38, -0.74]] as const) {
    const low = wb > 0 ? flat : 0;
    m.box(wa - 0.32, wa + 0.32, wb - 0.13, wb + 0.13, y - 0.05, y + 0.62 - low, TYRE, MAT_PLAIN);
  }
  const b0 = y + 0.32;
  const b1 = y + 0.95;
  m.box(-2.2, 2.2, -0.88, 0.88, b0, b1, paint, MAT_METAL, true);
  // Bumpers.
  m.box(2.2, 2.28, -0.84, 0.84, b0 + 0.05, b0 + 0.22, [90, 88, 84], MAT_METAL);
  m.box(-2.28, -2.2, -0.84, 0.84, b0 + 0.05, b0 + 0.22, [90, 88, 84], MAT_METAL);
  // Cabin: sloped windscreen and rear window, glass sides, roof.
  const c0 = b1;
  const c1 = y + 1.48;
  const fa0 = 1.05;
  const fa1 = 0.3;
  const ra0 = -1.3;
  const ra1 = -1.0;
  const w0 = 0.8;
  const w1 = 0.7;
  m.quad([fa1, -w1, c1], [ra1, -w1, c1], [ra1, w1, c1], [fa1, w1, c1], [0, 0, 1], paint, MAT_METAL);
  m.quad([fa0, -w0, c0], [fa0, w0, c0], [fa1, w1, c1], [fa1, -w1, c1], [c1 - c0, 0, fa0 - fa1], CAR_GLASS, MAT_GLASS);
  m.quad([ra0, -w0, c0], [ra0, w0, c0], [ra1, w1, c1], [ra1, -w1, c1], [-(c1 - c0), 0, ra1 - ra0], CAR_GLASS, MAT_GLASS);
  for (const sgn of [-1, 1]) {
    m.poly([[ra0, sgn * w0, c0], [fa0, sgn * w0, c0], [fa1, sgn * w1, c1], [ra1, sgn * w1, c1]], [0, sgn, 0.12], CAR_GLASS, MAT_GLASS);
  }
  m.tiltA = 0;
  m.tiltB = 0;
}

/** A wooden pole with a cross-arm; wires sag to the next pole. */
function pole(m: MeshBuilder, p: Prop, next: Prop | undefined): void {
  const y = p.base;
  const top = y + p.height;
  const r = p.ha;
  m.box(-r, r, -r, r, y - 0.3, top, POLE, MAT_BOARDS);
  m.box(-0.06, 0.06, -0.95, 0.95, top - 0.62, top - 0.48, POLE, MAT_BOARDS, true);
  for (const wb of [-0.8, 0, 0.8]) m.box(-0.04, 0.04, wb - 0.04, wb + 0.04, top - 0.48, top - 0.36, [190, 196, 190], MAT_PLAIN);
  if (!next) return;
  const na = localA(p, next.x, next.z);
  const nb = localB(p, next.x, next.z);
  const ny = next.base + next.height;
  const SEG = 10;
  const sag = 0.55;
  for (const wb of [-0.8, 0, 0.8]) {
    let prev: P3 = [0, wb, top - 0.36];
    for (let k = 1; k <= SEG; k++) {
      const t = k / SEG;
      const cur: P3 = [na * t, nb * t + wb, top - 0.36 + (ny - top) * t - sag * 4 * t * (1 - t)];
      beam(m, prev, cur, 0.035, 0.035, WIRE, MAT_PLAIN);
      prev = cur;
    }
  }
}

/**
 * A fence along local a (−ha..ha) following the ground: pickets on two rails,
 * or posts and rails. Leaning fences tip about their foot.
 */
function fence(m: MeshBuilder, p: Prop, ground: GroundSampler, tint: Tint): void {
  const lean = p.wear;
  const cosL = 1 / Math.sqrt(1 + lean * lean);
  const g = (a: number): number => ground(worldX(p, a, 0), worldZ(p, a, 0));
  // A point `up` m up the fence at a, `out` m across it.
  const P = (a: number, out: number, up: number, base: number): P3 => [a, out + lean * up, base + up * cosL];
  let wood = p.style === 0 ? PICKET : RAIL;
  if (lean !== 0) wood = faded(mixColor(wood, [120, 116, 108], 0.35), 0.2);
  if (tint === 1) wood = bleached(wood, 0.4);
  const H = p.height;
  const L = p.ha;
  // Posts every ~2.2 m, ends included.
  const posts = Math.max(1, Math.round((2 * L) / 2.2));
  const post = (a: number): void => {
    const base = g(a) - 0.15;
    const s = 0.05;
    const up = H + 0.15 + 0.08;
    const c = [P(a - s, -s, 0, base), P(a + s, -s, 0, base), P(a + s, s, 0, base), P(a - s, s, 0, base)];
    const t = [P(a - s, -s, up, base), P(a + s, -s, up, base), P(a + s, s, up, base), P(a - s, s, up, base)];
    prism(m, c, t, wood, MAT_BOARDS);
  };
  for (let k = 0; k <= posts; k++) post(-L + (2 * L * k) / posts);
  // Rails between the posts, following the ground.
  const rails = p.style === 0 ? [0.25, 0.75] : [0.4, 0.85];
  for (let k = 0; k < posts; k++) {
    const a0 = -L + (2 * L * k) / posts;
    const a1 = -L + (2 * L * (k + 1)) / posts;
    const g0 = g(a0);
    const g1 = g(a1);
    for (const r of rails) {
      const out = p.style === 0 ? 0.07 : 0;
      beam(m, P(a0, out, r, g0), P(a1, out, r, g1), 0.04, p.style === 0 ? 0.07 : 0.11, wood, MAT_BOARDS);
    }
  }
  if (p.style !== 0) return;
  // Pickets, pointed; leaning fences have lost some.
  const pitch = 0.17;
  const n = Math.floor((2 * L) / pitch);
  for (let k = 0; k < n; k++) {
    if (lean !== 0 && (mix32(p.seed, k) & 7) < 2) continue;
    const a = -L + pitch * (k + 0.5);
    const base = g(a) - 0.08;
    const w = 0.045;
    const top = H + 0.08 - 0.08;
    const front = [P(a - w, 0, 0, base), P(a + w, 0, 0, base), P(a + w, 0, top, base), P(a, 0, top + 0.08, base), P(a - w, 0, top, base)];
    m.poly(front, [0, -1, 0], wood, MAT_PLAIN);
    const back = front.map((q): P3 => [q[0], q[1] + 0.025, q[2]]);
    m.poly(back, [0, 1, 0], wood, MAT_PLAIN);
  }
}

/** Four side faces and the top of a solid from its bottom and top corner rings (counter-clockwise from above). */
function prism(m: MeshBuilder, bottom: readonly P3[], top: readonly P3[], c: Color, mat: number): void {
  for (let k = 0; k < 4; k++) {
    const a0 = bottom[k];
    const a1 = bottom[(k + 1) % 4];
    const t0 = top[k];
    const t1 = top[(k + 1) % 4];
    if (!a0 || !a1 || !t0 || !t1) continue;
    // Outward: to the right of the edge seen from above (the ring runs counter-clockwise in (a, b)).
    m.quad(a0, a1, t1, t0, [a1[1] - a0[1], a0[0] - a1[0], 0], c, mat);
  }
  m.poly(top, [0, 0, 1], c, mat);
}

/** A heap of broken masonry and boards against a ruined building's wall. */
function rubble(m: MeshBuilder, p: Prop, wall: Color): void {
  const h = p.seed;
  const y = p.base;
  const n = 6 + (h % 4);
  for (let k = 0; k < n; k++) {
    const r = (s: number): number => (mix32(h, k * 13 + s) & 1023) / 1023;
    const la = 0.2 + 0.4 * r(1);
    const lb = 0.15 + 0.25 * r(2);
    const a = (r(3) * 2 - 1) * Math.max(0, p.ha - la);
    const b = (r(4) * 2 - 1) * Math.max(0, p.hb - lb);
    // Taller towards the middle of the heap.
    const centre = 1 - Math.min(1, Math.hypot(a / (p.ha + 0.01), b / (p.hb + 0.01)));
    const top = y + p.height * (0.35 + 0.65 * centre) * (0.6 + 0.4 * r(5));
    const c = r(6) < 0.5 ? faded(wall, 0.3 + 0.3 * r(7)) : mixColor([150, 146, 138], [110, 104, 96], r(7));
    m.box(a - la, a + la, b - lb, b + lb, y - 0.1, top, c, r(6) < 0.5 ? MAT_PLAIN : MAT_BRICK);
  }
  // A couple of boards on top, lying at an angle.
  for (let k = 0; k < 2; k++) {
    const r = (s: number): number => (mix32(h, 900 + k * 7 + s) & 1023) / 1023;
    const a0 = -p.ha * r(1);
    const a1 = p.ha * r(2);
    beam(m, [a0, (r(3) - 0.5) * p.hb, y + p.height * 0.8], [a1, (r(4) - 0.5) * p.hb, y + p.height * 0.3], 0.18, 0.04, PLANK, MAT_BOARDS);
  }
}

function prop(m: MeshBuilder, p: Prop, site: Site, ground: GroundSampler, tint: Tint): void {
  m.frame(p);
  m.floor = Number.isNaN(p.base) ? ground(p.x, p.z) : p.base;
  m.seed = lookBits(p.seed, 0);
  if (p.kind === 'car') car(m, p, tint);
  else if (p.kind === 'pole') pole(m, p, site.props[p.style]);
  else if (p.kind === 'fence') fence(m, p, ground, tint);
  else {
    const b = site.buildings[p.wear];
    rubble(m, p, b ? look(b, tint).wall : PLASTER);
  }
}

// --- Chunks -------------------------------------------------------------------

/** Chunk (cx, cz) owning a point: buildings, structures and props go to the chunk holding their centre. */
export function ownerChunk(x: number, z: number): [number, number] {
  return [Math.floor(x / CHUNK_SIZE), Math.floor(z / CHUNK_SIZE)];
}

/** Everything of the sites owned by chunk (cx, cz), or null if none. `ground` places fences. */
export function buildTownMesh(sites: readonly Site[], cx: number, cz: number, ground: GroundSampler): TownMeshData | null {
  const m = new MeshBuilder(cx * CHUNK_SIZE, cz * CHUNK_SIZE);
  let count = 0;
  const mine = (x: number, z: number): boolean => {
    const [ocx, ocz] = ownerChunk(x, z);
    return ocx === cx && ocz === cz;
  };
  for (const site of sites) {
    const tint = biomeTint(site.biome);
    for (const b of site.buildings) {
      if (!mine(b.x, b.z)) continue;
      building(m, b, tint);
      count++;
    }
    for (const s of site.structures) {
      if (!mine(s.x, s.z)) continue;
      structure(m, s);
      count++;
    }
    for (const p of site.props) {
      if (!mine(p.x, p.z)) continue;
      prop(m, p, site, ground, tint);
      count++;
    }
  }
  return m.empty ? null : m.finish(count);
}
