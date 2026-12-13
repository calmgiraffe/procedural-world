// Terrain vertex displacement, shared by the colour and depth (shadow) passes.
// Requires defines CHUNK_CELLS_I (int) and CELL_SIZE_F (float).

uniform highp sampler2D uHeight;
// x: grid step in cells, y: morph toward a grid of twice the step (0..1),
// z: skirt depth in meters, w: LOD level (wireframe tint)
uniform vec4 uLod;
// Snap step for each chunk edge (-x, +x, -z, +z) in cells. Both chunks that
// share an edge use the same step, so their edge vertices agree exactly.
uniform vec4 uEdge;

float terrainTexel(int i, int j) {
  return texelFetch(uHeight, ivec2(i, j), 0).r;
}

// Height at integer cell (i, j) as drawn by a grid of step s: reproduces that
// grid's triangles (diagonal from (i0, j0) to (i0 + s, j0 + s)).
float terrainGridHeight(int i, int j, int s) {
  int i0 = (i / s) * s;
  int j0 = (j / s) * s;
  int di = i - i0;
  int dj = j - j0;
  float h00 = terrainTexel(i0, j0);
  if (di == 0 && dj == 0) return h00;
  int i1 = min(i0 + s, CHUNK_CELLS_I);
  int j1 = min(j0 + s, CHUNK_CELLS_I);
  float fx = float(di) / float(s);
  float fz = float(dj) / float(s);
  float h11 = terrainTexel(i1, j1);
  if (fz >= fx) {
    float h01 = terrainTexel(i0, j1);
    return h00 + (h11 - h01) * fx + (h01 - h00) * fz;
  }
  float h10 = terrainTexel(i1, j0);
  return h00 + (h10 - h00) * fx + (h11 - h10) * fz;
}

// Chunk-local position (meters) of a grid vertex; `cell` receives its texel.
vec3 terrainLocalPosition(vec3 gridPos, out vec2 cell) {
  int i = int(gridPos.x + 0.5);
  int j = int(gridPos.z + 0.5);
  int s = int(uLod.x + 0.5);
  int edge = 0;
  if (i == 0) edge = int(uEdge.x + 0.5);
  else if (i == CHUNK_CELLS_I) edge = int(uEdge.y + 0.5);
  if (j == 0) edge = max(edge, int(uEdge.z + 0.5));
  else if (j == CHUNK_CELLS_I) edge = max(edge, int(uEdge.w + 0.5));
  float h;
  if (edge > 0) {
    h = terrainGridHeight(i, j, edge);
  } else {
    h = terrainTexel(i, j);
    if (uLod.y > 0.0) h = mix(h, terrainGridHeight(i, j, 2 * s), uLod.y);
  }
  h -= gridPos.y * uLod.z;
  cell = vec2(float(i), float(j));
  return vec3(float(i) * CELL_SIZE_F, h, float(j) * CELL_SIZE_F);
}
