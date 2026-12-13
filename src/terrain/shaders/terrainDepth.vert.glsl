void main() {
  vec2 cell;
  vec3 local = terrainLocalPosition(position, cell);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(local, 1.0);
}
