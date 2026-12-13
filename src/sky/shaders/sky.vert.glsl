// Fullscreen triangle at the far plane; the view ray is rebuilt from the
// projection scale terms (still valid with an oblique reflection projection).
varying vec3 vDir;
uniform mat4 uCameraRotation;

void main() {
  vec2 ndc = position.xy;
  vec3 viewDir = vec3(ndc.x / projectionMatrix[0][0], ndc.y / projectionMatrix[1][1], -1.0);
  vDir = (uCameraRotation * vec4(viewDir, 0.0)).xyz;
  gl_Position = vec4(ndc, 1.0, 1.0);
}
