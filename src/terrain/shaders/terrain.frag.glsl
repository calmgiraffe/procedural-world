// Terrain surface: biome-driven material mix with slope/height blending,
// triplanar rock, detail normals and distance fading.
// Prepended by TerrainMaterials: three's common/shadow chunks, the
// atmosphere + world lighting helpers, and biomeGlsl() from biomes.ts
// (biomeWeights(), biomeParams() and the material matrices).

uniform sampler2D uNormal;
uniform sampler2D uClimate;
uniform sampler2D uBiomeA;
uniform sampler2D uBiomeB;
// Town surface mask (world/pads.ts): signed distances to streets, roads and
// tracks (r) and footprints (g); paved (b >= 0.5; roads carry wear as
// 1 - b), and the signed offset from a road's centreline (a; 0 off roads).
uniform sampler2D uSurface;
uniform highp sampler2DArray uDetail;
uniform vec4 uLod;
uniform float uWireTint;

varying vec2 vUv;
varying vec3 vWorldPos;

const float L_ROCK = 0.0;
const float L_GRASS = 1.0;
const float L_DIRT = 2.0;
const float L_SAND = 3.0;
const float L_SNOW = 4.0;

vec3 detailNormal(vec4 t) {
  vec2 n = t.rg * 2.0 - 1.0;
  return vec3(n, sqrt(max(0.0, 1.0 - dot(n, n))));
}

void writeColor(vec3 c) {
  gl_FragColor = vec4(c, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}

// Mesa strata: colour bands cycling with height (in band units), fading to
// their average where a pixel spans more than about one band.
vec3 mesaBands(float h, float bandStep) {
  float y = h / MESA_BAND_SPACING;
  float a = smoothstep(-0.3, 0.3, sin(y * 6.2832));
  float b = smoothstep(-0.2, 0.4, sin(y * 2.17 + 1.3));
  float c = smoothstep(-0.5, 0.5, sin(y * 0.61 + 0.4));
  vec3 col = mix(mix(MESA_BAND_0, MESA_BAND_1, a), mix(MESA_BAND_2, MESA_BAND_3, b), c);
  vec3 avg = (MESA_BAND_0 + MESA_BAND_1 + MESA_BAND_2 + MESA_BAND_3) * 0.25;
  return mix(col, avg, smoothstep(0.15, 0.6, bandStep));
}

// Height-based blend of four weighted materials: the "taller" detail wins at
// transitions, which gives grass tufts in sand, snow in rock cracks, etc.
vec4 heightBlend(vec4 w, vec4 hgt) {
  vec4 v = w + hgt * 0.6 * step(0.001, w);
  float m = max(max(v.x, v.y), max(v.z, v.w)) - 0.25;
  vec4 b = max(v - m, 0.0) * step(0.001, w);
  return b / max(dot(b, vec4(1.0)), 1e-4);
}

void main() {
  float dist = length(vWorldPos - cameraPosition);

  // Seabed seen from above through the water surface: light is absorbed on
  // its way down and again along the (refracted) view ray back up, while the
  // water body scatters its own colour in. The water surface itself only adds
  // the reflection on top. Deep enough, nothing of the seabed survives.
  // Atmospheric fog applies only to the part of the ray above the water.
  vec3 fogPos = vWorldPos;
  float fogDist = dist;
  vec3 waterT = vec3(1.0);
  vec3 waterIn = vec3(0.0);
  float wd = -vWorldPos.y;
  if (wd > 0.0 && uUnderwater < 0.5 && cameraPosition.y > 0.0) {
    float drop = cameraPosition.y - vWorldPos.y;
    float sinV = clamp(drop / max(dist, 1e-3), 0.0, 1.0);
    float cosT = sqrt(1.0 - (1.0 - sinV * sinV) / 1.7689);
    vec3 up = exp(-WATER_ABSORB * (wd / cosT));
    waterT = up * exp(-WATER_ABSORB * wd);
    waterIn = waterScatter() * (1.0 - up);
    float toSurface = cameraPosition.y / drop;
    fogPos = mix(cameraPosition, vWorldPos, toSurface);
    fogDist = dist * toSurface;
    if (max(waterT.r, max(waterT.g, waterT.b)) < 0.004) {
      writeColor(applyFog(waterIn, fogPos, fogDist));
      return;
    }
  }

  vec4 nt = texture2D(uNormal, vUv);
  vec2 nxz = nt.rg * 2.0 - 1.0;
  vec3 N = normalize(vec3(nxz.x, sqrt(max(0.0, 1.0 - dot(nxz, nxz))), nxz.y));
  float flow = nt.b;
  float erosion = nt.a * 2.0 - 1.0;
  vec4 cl = texture2D(uClimate, vUv);
  float t0 = mix(TEMP_MIN, TEMP_MAX, cl.r);
  float forestC = cl.b;
  float variation = cl.a;
  float h = vWorldPos.y;
  float slope = 1.0 - N.y;
  vec4 surf = texture2D(uSurface, vUv);
  float streetD = surf.r * (255.0 / SURFACE_SCALE) - SURFACE_RANGE;
  float builtD = surf.g * (255.0 / SURFACE_SCALE) - SURFACE_RANGE;
  float paved = smoothstep(0.2, 0.45, surf.b);
  float wear = clamp((1.0 - surf.b) * 2.0, 0.0, 1.0) * paved;
  float onRoad = smoothstep(0.05, 0.2, surf.a);
  float lat = abs(surf.a * (255.0 / SURFACE_SCALE) - SURFACE_RANGE);

  // Biome weights: region biomes from the chunk's 8 m textures, overlays
  // (alpine, coast, ocean) per pixel, exactly as composeBiomeWeights.
  vec2 bUv = vUv * BIOME_UV_SCALE + BIOME_UV_OFFSET;
  vec4 wA;
  vec4 wB;
  vec3 wO;
  biomeWeights(texture2D(uBiomeA, bUv), texture2D(uBiomeB, bUv), t0, h, slope, wA, wB, wO);
  float mesaW = wB.y;
  float marshW = wB.z;
  // Snow caps alpine ground above the snow line, in place of its ground layers.
  float snowLine = wO.x * (1.0 - smoothstep(SNOW_T.x, SNOW_T.y, temperatureAt(t0, h)));
  vec3 wOg = vec3(wO.x - snowLine, wO.yz);
  BiomeParams bp = biomeParams(wA, wB, wO, wOg);
  vec4 pGrass = bp.grass;
  vec4 pDirt = bp.dirt;
  vec4 pSand = bp.sand;
  vec4 pRock = bp.rock;
  vec4 pCanopy = bp.canopy;
  // Derivatives must be taken outside the branches below.
  float bandStep = fwidth(h) / MESA_BAND_SPACING;

  // Render space is world space shifted by a multiple of 1024 m (floating
  // origin), and every texture tiles at a size dividing 1024 m, so render-space
  // coordinates sample them seamlessly.
  vec3 wp = vWorldPos;
  float near = 1.0 - smoothstep(150.0, 700.0, dist);

  // Large-scale breakup noise (smooth drift layer at 256 m).
  float macro = texture(uDetail, vec3(wp.xz / 256.0, L_SNOW)).a;
  float macro2 = texture(uDetail, vec3(wp.xz / 1024.0 + 0.37, L_GRASS)).b;

  // --- ground materials (top projection) ---
  // The 8-16 m detail only matters up close: past ~900 m (and in the
  // half-resolution water reflection) the filtered textures are flat anyway,
  // so the lookups are skipped and neutral values used instead.
  float detailW = (1.0 - smoothstep(550.0, 900.0, dist)) * (1.0 - uReflectionPass);
  const vec4 FLAT = vec4(0.5);
  vec4 tGrass = FLAT;
  vec4 tDirt = FLAT;
  vec4 tSand = FLAT;
  vec4 tSnow = FLAT;
  if (detailW > 0.0) {
    vec2 uv8 = wp.xz / 8.0;
    tGrass = mix(FLAT, texture(uDetail, vec3(uv8, L_GRASS)), detailW);
    tDirt = mix(FLAT, texture(uDetail, vec3(uv8, L_DIRT)), detailW);
    tSand = mix(FLAT, texture(uDetail, vec3(uv8, L_SAND)), detailW);
    tSnow = mix(FLAT, texture(uDetail, vec3(wp.xz / 16.0, L_SNOW)), detailW);
  }

  // Litter and soil patches follow the forest clumping; runoff and erosion expose dirt everywhere.
  float patches = 0.25 + 1.5 * smoothstep(0.45, 0.85, forestC + (macro - 0.5) * 0.3);
  float grassW = pGrass.a;
  float dirtW = 0.02 + pDirt.a * patches + smoothstep(0.35, 0.8, flow) * 0.7 + smoothstep(0.1, 0.5, erosion) * 0.9;
  // Town ground: trampled dirt around buildings and along street verges.
  float edgeN = (macro - 0.5) * 2.0 + (tDirt.a - 0.5) * 1.6;
  float yard = (1.0 - smoothstep(0.4, 3.0, builtD + edgeN)) + 0.6 * (1.0 - smoothstep(0.0, 1.6, streetD + edgeN * 0.6));
  yard = clamp(yard, 0.0, 1.0);
  float street = 1.0 - smoothstep(-0.3, 0.1, streetD + (tDirt.a - 0.5) * 0.5);
  // Worn roads crumble at the edges; tracks keep a grass strip between the wheel ruts.
  street *= 1.0 - onRoad * paved * wear * (1.0 - smoothstep(-1.1, -0.2, streetD + (tDirt.a - 0.5) * 1.2 + (macro - 0.5) * 0.8));
  float strip = onRoad * (1.0 - paved) * (1.0 - smoothstep(0.2, 0.45, lat + (tDirt.a - 0.5) * 0.3));
  street *= 1.0 - 0.75 * strip;
  dirtW += yard * 1.4;
  grassW *= 1.0 - 0.85 * yard;
  float sandW = pSand.a;
  float snowW = snowLine * (1.0 - smoothstep(0.45, 0.62, slope));
  // Snow line breakup.
  snowW *= smoothstep(0.2, 0.5, snowW + (macro - 0.5) * 0.6);
  vec4 gw = heightBlend(vec4(grassW, dirtW, sandW, snowW), vec4(tGrass.a, tDirt.a, tSand.a, tSnow.a));

  // Biome colours.
  vec3 grassCol = layerColor(pGrass, GRASS_DEFAULT);
  grassCol *= 0.8 + 0.4 * variation;
  grassCol = mix(grassCol, grassCol * vec3(1.15, 1.05, 0.7), macro2 * 0.6);
  vec3 dirtCol = layerColor(pDirt, DIRT_DEFAULT) * mix(1.0, 0.6, smoothstep(0.4, 0.9, flow));
  vec3 sandCol = layerColor(pSand, SAND_DEFAULT);
  // Wet sand right at the waterline.
  float wet = 1.0 - smoothstep(0.2, 1.4, h);
  sandCol *= mix(1.0, 0.62, wet * wO.y);
  vec3 snowCol = vec3(0.86, 0.89, 0.94);

  vec3 groundAlb = grassCol * gw.x * mix(1.0, tGrass.b * 2.0, near)
                 + dirtCol * gw.y * mix(1.0, tDirt.b * 2.0, near)
                 + sandCol * gw.z * mix(1.0, tSand.b * 2.0, near)
                 + snowCol * gw.w * mix(1.0, tSnow.b * 2.0, near);
  float groundH = dot(gw, vec4(tGrass.a, tDirt.a, tSand.a, tSnow.a));
  vec3 gdn = detailNormal(tGrass) * gw.x + detailNormal(tDirt) * gw.y + detailNormal(tSand) * gw.z + detailNormal(tSnow) * gw.w;
  vec3 groundN = normalize(vec3(N.x + gdn.x * near, N.y, N.z + gdn.y * near));

  // --- rock (triplanar) ---
  float rockSlope = pRock.a + (macro - 0.5) * 0.14;
  float rockW = smoothstep(rockSlope - 0.07, rockSlope + 0.07, slope);
  rockW = max(rockW, smoothstep(-0.25, -0.7, erosion) * 0.6);
  rockW *= 1.0 - wO.z * 0.8;
  rockW *= 1.0 - max(street, yard);

  vec3 albedo = groundAlb;
  vec3 Nf = groundN;
  float cavity = groundH;
  if (rockW > 0.002) {
    vec3 bw = pow(abs(N), vec3(4.0));
    bw /= bw.x + bw.y + bw.z;
    vec4 rx = FLAT;
    vec4 ry = FLAT;
    vec4 rz = FLAT;
    if (detailW > 0.0) {
      vec3 p = wp / 16.0;
      rx = mix(FLAT, texture(uDetail, vec3(p.zy, L_ROCK)), detailW);
      ry = mix(FLAT, texture(uDetail, vec3(p.xz, L_ROCK)), detailW);
      rz = mix(FLAT, texture(uDetail, vec3(p.xy, L_ROCK)), detailW);
    }
    // Second, larger scale breaks up tiling.
    vec3 q = wp / 64.0 + 0.5;
    float big = texture(uDetail, vec3(q.zy, L_ROCK)).b * bw.x + texture(uDetail, vec3(q.xz, L_ROCK)).b * bw.y + texture(uDetail, vec3(q.xy, L_ROCK)).b * bw.z;
    vec3 tx = detailNormal(rx);
    vec3 ty = detailNormal(ry);
    vec3 tz = detailNormal(rz);
    float k = near * 1.0;
    tx = vec3(tx.xy * k + N.zy, N.x);
    ty = vec3(ty.xy * k + N.xz, N.y);
    tz = vec3(tz.xy * k + N.xy, N.z);
    vec3 rockN = normalize(tx.zyx * bw.x + ty.xzy * bw.y + tz.xyz * bw.z);
    float rockAlbMod = rx.b * bw.x + ry.b * bw.y + rz.b * bw.z;
    float rockH = rx.a * bw.x + ry.a * bw.y + rz.a * bw.z;

    // Mesa rock shows its strata: its share of the blend is banded by height.
    vec3 rockCol = pRock.rgb;
    if (mesaW > 0.002) rockCol += mesaW * (mesaBands(h + (macro - 0.5) * 6.0, bandStep) - ROCK_B[1].rgb);
    rockCol *= (0.75 + 0.5 * macro) * (0.8 + 0.4 * big * 2.0 - 0.4);
    vec3 rockAlb = rockCol * mix(1.0, rockAlbMod * 2.0, near);

    // Height blend rock against the ground mix.
    float rv = rockW + rockH * 0.5;
    float gv = (1.0 - rockW) + groundH * 0.5;
    float m = max(rv, gv) - 0.2;
    float br = max(rv - m, 0.0);
    float bg = max(gv - m, 0.0);
    float tr = br / max(br + bg, 1e-4);
    // Snow settles on rock ledges that aren't too steep.
    float snowOnRock = snowLine * (1.0 - smoothstep(0.5, 0.75, slope)) * smoothstep(0.35, 0.7, rockH + rockN.y * 0.4);
    rockAlb = mix(rockAlb, snowCol, snowOnRock);
    albedo = mix(groundAlb, rockAlb, tr);
    Nf = normalize(mix(groundN, rockN, tr));
    cavity = mix(groundH, rockH, tr);
  }

  // Marsh ground near the water is dark and wet.
  float marshWet = marshW * (1.0 - smoothstep(0.35, 1.1, h));
  albedo *= mix(1.0, 0.55, marshWet);

  // --- streets ---
  // Old asphalt (cracked and patched) on paved streets; packed dirt on lanes.
  if (street > 0.001) {
    vec4 tA = detailW > 0.0 ? mix(FLAT, texture(uDetail, vec3(wp.xz / 4.0, L_ROCK)), detailW) : FLAT;
    float patchN = texture(uDetail, vec3(wp.xz / 32.0 + 0.21, L_DIRT)).a;
    vec3 asphalt = vec3(0.082, 0.08, 0.077) * (0.78 + 0.45 * tA.b) * mix(1.0, 1.25, smoothstep(0.55, 0.75, patchN));
    // Cracks: more of them, and more patches, on worn roads away from towns.
    float crackT = 0.12 + 0.1 * wear;
    asphalt *= mix(1.0, 0.55, (1.0 - smoothstep(crackT, crackT + 0.08, tA.a)) * near);
    asphalt = mix(asphalt, asphalt * vec3(1.3, 1.25, 1.15), wear * smoothstep(0.5, 0.7, patchN));
    // A faded centre line, broken up where the road is worn.
    float lineW = fwidth(lat);
    float line = onRoad * (1.0 - smoothstep(0.07 - lineW, 0.07 + lineW, lat));
    line *= (0.55 - 0.4 * wear) * smoothstep(0.25 + 0.5 * wear, 0.45 + 0.5 * wear, tA.a + (patchN - 0.5) * 0.3);
    asphalt = mix(asphalt, vec3(0.62, 0.58, 0.45), line);
    vec3 lane = dirtCol * 0.9 * mix(1.0, tDirt.b * 2.0, near);
    // Wheel ruts on tracks: darker, packed.
    lane *= 1.0 - 0.28 * onRoad * (1.0 - smoothstep(0.15, 0.4, abs(lat - 0.8)));
    vec3 streetCol = mix(lane, asphalt, paved);
    albedo = mix(albedo, streetCol, street);
    Nf = normalize(mix(Nf, normalize(vec3(N.x + (tA.r - 0.5) * 0.2 * near, N.y, N.z + (tA.g - 0.5) * 0.2 * near)), street));
    cavity = mix(cavity, 0.6 + 0.4 * tA.a, street);
  }

  // --- woodland ---
  // Tree cover per biome (BIOME_MATERIALS.canopyDensity). Under trees the
  // floor is shaded; past the trees' draw distance the canopy itself takes
  // over, with its colour and self-shadowing.
  float clearing = 0.45 + 0.55 * smoothstep(0.2, 0.65, variation);
  // No trees on town ground (vegetation/placement.ts keeps the same clearances).
  float townOpen = smoothstep(2.0, 4.0, min(builtD, streetD + 1.0));
  float treeOdds = pCanopy.a * clearing * townOpen
                 * (1.0 - smoothstep(0.2, 0.34, slope)) * (1.0 - smoothstep(0.45, 0.8, flow)) * step(1.8, h);
  float canopy = clamp(treeOdds * 1.1, 0.0, 1.0);
  float canopyFar = canopy * smoothstep(TREE_FADE_START, TREE_FADE_END, dist);
  vec3 canopyCol = layerColor(pCanopy, CANOPY_DEFAULT);
  albedo = mix(albedo * mix(1.0, 0.82, canopy), canopyCol, canopyFar);
  Nf = normalize(mix(Nf, N, canopyFar));

  // --- lighting ---
  float shadow = 1.0;
  #if defined( USE_SHADOWMAP ) && NUM_SUN_LIGHT_SHADOWS > 0
    shadow = getSunShadow(sunShadowMap[0], sunLightShadows[0], 0);
  #endif
  float ao = mix(0.72, 1.0, cavity) * mix(1.0, 0.8, smoothstep(0.5, 1.0, flow)) * mix(1.0, 0.7, canopyFar);
  // Highlights (snow, wet marsh): detail normals can't light a surface whose macro normal faces away.
  float ndl = max(dot(Nf, uLightDir), 0.0) * smoothstep(-0.02, 0.12, dot(N, uLightDir));
  // Painted look: light mostly by the broad shape, little of the detail normal.
  vec3 Ns = normalize(mix(N, Nf, 0.3));
  float mask = smoothstep(-0.3, 0.0, dot(N, uLightDir));
  vec3 color = albedo * (uLightColor * styleSun(dot(Ns, uLightDir), shadow * mask) + hemiAmbient(Ns) * mix(0.85, 1.0, ao) * 0.62);
  float snowAmt = gw.w * (1.0 - rockW);
  float sheen = marshWet * (1.0 - canopyFar);
  if (snowAmt > 0.01 || sheen > 0.01) {
    vec3 V = normalize(cameraPosition - vWorldPos);
    float nh = max(dot(Nf, normalize(V + uLightDir)), 0.0);
    color += uLightColor * (snowAmt * 0.2 * pow(nh, 48.0) + sheen * 0.35 * pow(nh, 90.0)) * ndl * shadow;
  }
  color = color * waterT + waterIn;
  color = applyFog(color, fogPos, fogDist);

  if (uWireTint > 0.5) {
    vec3 lodCol = uLod.w < 0.5 ? vec3(0.9, 0.25, 0.2) : uLod.w < 1.5 ? vec3(0.95, 0.75, 0.2) : uLod.w < 2.5 ? vec3(0.25, 0.8, 0.3) : vec3(0.25, 0.5, 0.95);
    color = lodCol;
  }
  writeColor(color);
}
