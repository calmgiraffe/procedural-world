import { BufferAttribute, BufferGeometry, Sphere, Vector3 } from 'three';
import { CHUNK_CELLS, LOD_LEVELS } from '../config.ts';

/**
 * Shared terrain grid meshes, one per LOD level. All chunks draw the same
 * geometry; the vertex shader displaces it with the chunk's height texture.
 *
 * Vertex `position` = (i, skirt, j):
 *  - i, j: integer cell coordinates 0..CHUNK_CELLS (texel coordinates of the
 *    height texture), spaced 2^level apart;
 *  - skirt: 0 for surface vertices, 1 for skirt vertices that hang below the
 *    chunk edge to hide T-junction sparkles and not-yet-loaded neighbours.
 *
 * Every cell uses the same diagonal, from (i, j) to (i + 1, j + 1), so the
 * collision code can reproduce the drawn triangles exactly.
 */
export function createGridGeometry(level: number): BufferGeometry {
  const step = 1 << level;
  const n = CHUNK_CELLS / step + 1;
  const surfaceVerts = n * n;
  const edgeVerts = 4 * n;
  const pos = new Float32Array((surfaceVerts + edgeVerts) * 3);
  let v = 0;
  for (let b = 0; b < n; b++) {
    for (let a = 0; a < n; a++) {
      pos[v++] = a * step;
      pos[v++] = 0;
      pos[v++] = b * step;
    }
  }
  const surf = (a: number, b: number): number => b * n + a;

  // Skirt vertices: one copy of each edge vertex per edge (corners twice).
  // Edge e walks along the boundary; skirtIndex(e, t) is the copy of the t-th vertex.
  const edgeSurface: ((t: number) => number)[] = [
    (t) => surf(0, t), // -x
    (t) => surf(n - 1, t), // +x
    (t) => surf(t, 0), // -z
    (t) => surf(t, n - 1), // +z
  ];
  const outward: Vector3[] = [new Vector3(-1, 0, 0), new Vector3(1, 0, 0), new Vector3(0, 0, -1), new Vector3(0, 0, 1)];
  for (let e = 0; e < 4; e++) {
    const fn = edgeSurface[e];
    for (let t = 0; t < n; t++) {
      const s = fn(t);
      pos[v++] = pos[s * 3];
      pos[v++] = 1;
      pos[v++] = pos[s * 3 + 2];
    }
  }
  const skirtIndex = (e: number, t: number): number => surfaceVerts + e * n + t;

  const cells = (n - 1) * (n - 1);
  const index = new Uint16Array(cells * 6 + 4 * (n - 1) * 6);
  let k = 0;
  for (let b = 0; b < n - 1; b++) {
    for (let a = 0; a < n - 1; a++) {
      const v00 = surf(a, b);
      const v10 = surf(a + 1, b);
      const v01 = surf(a, b + 1);
      const v11 = surf(a + 1, b + 1);
      // Counter-clockwise seen from above (+y).
      index[k++] = v00;
      index[k++] = v01;
      index[k++] = v11;
      index[k++] = v00;
      index[k++] = v11;
      index[k++] = v10;
    }
  }

  // Skirt quads, wound so they face away from the chunk.
  const pa = new Vector3();
  const pb = new Vector3();
  const pc = new Vector3();
  const nrm = new Vector3();
  const corner = (idx: number, out: Vector3): Vector3 => out.set(pos[idx * 3], -pos[idx * 3 + 1], pos[idx * 3 + 2]);
  for (let e = 0; e < 4; e++) {
    const fn = edgeSurface[e];
    for (let t = 0; t < n - 1; t++) {
      const a = fn(t);
      const b = fn(t + 1);
      const as = skirtIndex(e, t);
      const bs = skirtIndex(e, t + 1);
      corner(a, pa);
      corner(b, pb);
      corner(bs, pc);
      nrm.subVectors(pb, pa).cross(pc.sub(pa));
      if (nrm.dot(outward[e]) > 0) {
        index[k++] = a;
        index[k++] = b;
        index[k++] = bs;
        index[k++] = a;
        index[k++] = bs;
        index[k++] = as;
      } else {
        index[k++] = a;
        index[k++] = bs;
        index[k++] = b;
        index[k++] = a;
        index[k++] = as;
        index[k++] = bs;
      }
    }
  }

  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(pos, 3));
  geo.setIndex(new BufferAttribute(index, 1));
  // Positions are texel coordinates, not meters: chunks cull with their own spheres.
  geo.boundingSphere = new Sphere(new Vector3(), Infinity);
  return geo;
}

/** The four shared grids (2, 4, 8 and 16 m spacing). */
export class LodGrids {
  readonly geometries: BufferGeometry[] = [];

  constructor() {
    for (let level = 0; level < LOD_LEVELS; level++) this.geometries.push(createGridGeometry(level));
  }

  /** Triangle count of the surface (without skirts) at a level. */
  static surfaceTriangles(level: number): number {
    const cells = CHUNK_CELLS >> level;
    return cells * cells * 2;
  }

  dispose(): void {
    for (const g of this.geometries) g.dispose();
  }
}
