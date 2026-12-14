// Water surface at sea level: scrolling ripple normals, Fresnel reflection
// (the planar mirror pass, or the sky where it is skipped), sun and moon
// glint, shoreline foam from the depth atlas, and fog.
//
// Output is premultiplied: the seabed below (already darkened and tinted by
// the water column in the terrain shader) shows through with 1 - alpha.
// Prepended: three's common/shadow chunks, atmosphere.glsl and world.glsl.

uniform highp sampler2DArray uDetail;
uniform sampler2D uReflection;
uniform float uReflectionOn;
uniform sampler2D uDepthAtlas;
uniform sampler2D uSlots;
uniform vec2 uAtlasOffset;

varying vec3 vWorldPos;
varying vec4 vReflCoord;

const float L_SAND = 3.0;
const float L_WATER = 5.0;

void writeColor(vec3 c, float a) {
  gl_FragColor = vec4(c, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}

// Ripples from three scrolling layers of the tileable water texture. Tile
// sizes divide 1024 m, so floating-origin shifts are seamless; the middle
// layer is turned by an integer matrix (keeps that property) to break up
// repetition.
vec3 waterNormal(vec2 p, float dist, float calm) {
  float t = uTime;
  vec2 a = texture(uDetail, vec3(p / 64.0 + t * vec2(0.0090, 0.0055), L_WATER)).rg * 2.0 - 1.0;
  mat2 turn = mat2(2.0, -1.0, 1.0, 2.0);
  vec2 b = texture(uDetail, vec3(turn * p / 64.0 + t * vec2(-0.016, 0.011), L_WATER)).rg * 2.0 - 1.0;
  b = transpose(turn) * b * 0.4472;
  vec2 c = texture(uDetail, vec3(p / 8.0 + t * vec2(0.045, -0.06), L_WATER)).rg * 2.0 - 1.0;
  float fine = 1.0 - smoothstep(40.0, 300.0, dist);
  vec2 s = (a * 0.5 + b * 0.4 + c * 0.3 * fine) * calm;
  return normalize(vec3(s.x, 1.0, s.y));
}

void main() {
  vec2 suv = vWorldPos.xz / ATLAS_WORLD_F + uAtlasOffset;
  // No terrain loaded here yet: don't paint water over the gap.
  if (texture2D(uSlots, suv).r < 0.5) discard;
  float dv = texture2D(uDepthAtlas, suv + 0.5 / ATLAS_TEXELS_F).r;
  float depth = ATLAS_MAX_DEPTH_F * dv * dv;

  vec3 toCam = cameraPosition - vWorldPos;
  float dist = length(toCam);
  vec3 V = toCam / dist;
  float calm = mix(0.35, 1.0, smoothstep(0.0, 4.0, depth));
  vec3 N = waterNormal(vWorldPos.xz, dist, calm);

  if (!gl_FrontFacing) {
    // Seen from below: Snell's window onto the sky, fading into total
    // internal reflection of the dark water beyond the critical angle.
    vec3 Nu = normalize(vec3(N.x * 0.4, 1.0, N.z * 0.4));
    float cosI = clamp(dot(V, -Nu), 0.0, 1.0);
    vec3 tr = refract(-V, -Nu, 1.33);
    vec3 skyDir = dot(tr, tr) > 1e-6 ? normalize(tr) : vec3(0.0, 1.0, 0.0);
    float Ft = 0.02 + 0.98 * pow(1.0 - cosI, 5.0);
    vec3 murk = underwaterMurk();
    float window = smoothstep(0.6, 0.72, cosI);
    // Keep the lookup above the horizon: the LUT is dark below it, which
    // would draw a black rim around the window.
    skyDir = normalize(vec3(skyDir.x, max(skyDir.y, 0.08), skyDir.z));
    vec3 col = mix(murk * 0.9, skyRadiance(skyDir) * (1.0 - Ft) * 0.5 + murk * Ft, window);
    col = mix(col, murk, 1.0 - exp(-dist * WATER_MURK_DISTANCE));
    writeColor(col, 1.0);
    return;
  }

  float NoV = clamp(dot(N, V), 0.0, 1.0);
  float F = 0.02 + 0.98 * pow(1.0 - NoV, 5.0);

  vec3 refl;
  if (uReflectionOn > 0.5) {
    vec2 ruv = vReflCoord.xy / vReflCoord.w + N.xz * 0.03 * smoothstep(0.0, 0.8, depth);
    refl = texture2D(uReflection, ruv).rgb;
  } else {
    vec3 R = reflect(-V, N);
    vec3 skyDir = normalize(vec3(R.x, abs(R.y), R.z));
    refl = skyRadiance(skyDir) * hazeTint(skyDir);
  }

  float shadow = 1.0;
  #if defined( USE_SHADOWMAP ) && NUM_SUN_LIGHT_SHADOWS > 0
    shadow = getSunShadow(sunShadowMap[0], sunLightShadows[0], 0);
  #endif

  // Glint of the sun (or moon): GGX, rougher where the ripples are filtered away.
  vec3 L = uLightDir;
  vec3 H = normalize(V + L);
  float NoH = max(dot(N, H), 0.0);
  float rough = mix(0.03, 0.14, smoothstep(30.0, 2000.0, dist));
  float a2 = rough * rough;
  float dd = NoH * NoH * (a2 - 1.0) + 1.0;
  float D = a2 / (PI * dd * dd);
  float Fh = 0.02 + 0.98 * pow(1.0 - max(dot(V, H), 0.0), 5.0);
  vec3 glint = uLightColor * (D * Fh / (4.0 * max(NoV, 0.08))) * shadow * smoothstep(-0.02, 0.06, L.y);

  // Shoreline foam: a ragged line at the waterline plus surges that roll in
  // toward the beach.
  vec2 p = vWorldPos.xz;
  float n1 = texture(uDetail, vec3(p / 32.0 + uTime * vec2(0.006, 0.004), L_WATER)).a;
  float n2 = texture(uDetail, vec3(p / 8.0 - uTime * vec2(0.012, 0.007), L_SAND)).a;
  float surge = 0.5 + 0.5 * sin(6.2831853 * (depth * 0.55 + uTime * 0.11 + n1 * 0.9));
  float band = smoothstep(0.62, 0.92, surge) * (1.0 - smoothstep(0.3, 2.2, depth));
  float edge = 1.0 - smoothstep(0.05, 0.3 + 0.35 * n1, depth);
  float foam = clamp(max(edge, band) * smoothstep(0.32, 0.62, n2 * 0.7 + n1 * 0.5), 0.0, 1.0);
  foam *= 1.0 - smoothstep(500.0, 1500.0, dist);
  vec3 foamCol = vec3(0.80, 0.84, 0.86) * (uLightColor * max(L.y, 0.0) * shadow + uSkyAmbient);

  vec3 color = refl * F + glint;
  float alpha = F;
  color = mix(color, foamCol, foam);
  alpha = mix(alpha, 1.0, foam);

  float fog = fogAmount(vWorldPos, dist);
  color = color * (1.0 - fog) + fogColorFor(-V) * alpha * fog;
  writeColor(color, alpha);
}
