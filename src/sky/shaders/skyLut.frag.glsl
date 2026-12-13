uniform vec3 uSunDir;
uniform float uCameraHeight;
varying vec2 vUv;

void main() {
  float az = vUv.x * PI;
  float l = vUv.y * 2.0 - 1.0;
  float lat = sign(l) * l * l * 0.5 * PI;
  // Local frame: the sun's azimuth is +x.
  vec3 dir = vec3(cos(lat) * cos(az), sin(lat), cos(lat) * sin(az));
  float sy = clamp(uSunDir.y, -1.0, 1.0);
  vec3 sun = vec3(sqrt(1.0 - sy * sy), sy, 0.0);
  vec3 ro = vec3(0.0, R_EARTH + max(uCameraHeight, 2.0), 0.0);
  gl_FragColor = vec4(atmoScatter(ro, dir, sun), 1.0);
}
