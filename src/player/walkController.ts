import { Vector3 } from 'three';
import { SEA_LEVEL } from '../config.ts';
import type { Input } from '../core/input.ts';
import { BOX_STRIDE } from '../world/collision.ts';

/** Eye height above the feet, m. */
export const EYE_HEIGHT = 1.7;
/** Physics runs in fixed steps of at most this length, s. */
const STEP = 1 / 120;
const GRAVITY = 22;
const JUMP_SPEED = 7;
const WALK_SPEED = 4.5;
const SPRINT_SPEED = 9.5;
const SNEAK_SPEED = 2;
const SWIM_SPEED = 2.6;
const SWIM_SPRINT_SPEED = 4.5;
const GROUND_ACCEL = 45;
const AIR_ACCEL = 6;
const WATER_ACCEL = 10;
const MAX_FALL_SPEED = 55;
/** Ground steeper than this (rise over run, 40 degrees) slows walking uphill. */
const SCRAMBLE_SLOPE = Math.tan((40 * Math.PI) / 180);
/** Steepest walkable ground (rise over run, 70 degrees); steeper slides you off. */
const MAX_WALK_SLOPE = Math.tan((70 * Math.PI) / 180);
/** Share of the uphill speed left at the steepest walkable ground (linear in angle from 40 degrees). */
const SCRAMBLE_MIN_SPEED = 0.1;
/** While grounded, the feet follow the ground down drops up to this per step. */
const SNAP_DOWN = 0.25;
/** Velocity lost per second while sliding down ground too steep to stand on. */
const SLIDE_FRICTION = 1.5;
const PLAYER_RADIUS = 0.35;

/** Near plane while flying, m. */
export const FLY_NEAR = 0.3;

/**
 * Near plane while walking: small enough that its corners stay inside the
 * player's collision radius (with a margin), so leaning into a wall never
 * cuts the view through it.
 */
export function walkNearPlane(fovDeg: number, aspect: number): number {
  const t = Math.tan((fovDeg * Math.PI) / 360);
  return Math.min(FLY_NEAR, (0.85 * PLAYER_RADIUS) / Math.sqrt(1 + t * t * (1 + aspect * aspect)));
}
/** Height of the body from the feet, for boxes with a height range, m. */
const BODY_HEIGHT = 1.8;
/** Water deeper than this at the player's position means swimming. */
const SWIM_DEPTH = 1.3;
/** Floating: eye this far above the surface. */
const FLOAT_EYE = 0.3;
/** Above this height over the ground, switching to walking lands you directly. */
const DROP_HEIGHT = 40;

/** The world as walking sees it. */
export interface WalkWorld {
  /** Exact height of the drawn ground, or null where terrain isn't loaded yet. */
  groundHeight(x: number, z: number): number | null;
  /** Writes solid obstacles near (x, z) as x, z, radius triples; returns how many. */
  obstacles(x: number, z: number, range: number, out: number[]): number;
  /** Writes oriented boxes near (x, z) (see BOX_STRIDE in world/collision.ts); returns how many. */
  boxes(x: number, z: number, range: number, out: number[]): number;
}

/**
 * Walking, wading and swimming on the heightfield, in fixed 120 Hz steps.
 * The position it moves is the eye; the feet are EYE_HEIGHT below it.
 */
export class WalkController {
  readonly velocity = new Vector3();
  grounded = false;
  swimming = false;
  private readonly obstacleData: number[] = [];
  private obstacleCount = 0;
  private readonly boxData: number[] = [];
  private boxCount = 0;
  private jumpQueued = false;
  private readonly wish = { x: 0, z: 0, speed: 0 };

  /** Starts walking at the eye position (dropping to the ground from high up). */
  enter(eye: Vector3, world: WalkWorld): void {
    this.velocity.set(0, 0, 0);
    this.grounded = false;
    this.jumpQueued = false;
    const g = world.groundHeight(eye.x, eye.z);
    if (g !== null && eye.y - EYE_HEIGHT - g > DROP_HEIGHT) eye.y = Math.max(g, SEA_LEVEL - SWIM_DEPTH) + EYE_HEIGHT;
  }

  update(dt: number, input: Input, eye: Vector3, yaw: number, world: WalkWorld): void {
    this.obstacleCount = world.obstacles(eye.x, eye.z, 6, this.obstacleData);
    this.boxCount = world.boxes(eye.x, eye.z, 6, this.boxData);
    if (input.wasPressed('Space')) this.jumpQueued = true;
    this.readWish(input, yaw);
    const steps = Math.max(1, Math.ceil(dt / STEP - 1e-6));
    const h = dt / steps;
    for (let i = 0; i < steps; i++) this.step(h, input, eye, world);
    // A press that found no ground to jump from is dropped, not kept for later.
    this.jumpQueued = false;
  }

  private readWish(input: Input, yaw: number): void {
    const fwd = (input.isDown('KeyW') ? 1 : 0) - (input.isDown('KeyS') ? 1 : 0);
    const strafe = (input.isDown('KeyD') ? 1 : 0) - (input.isDown('KeyA') ? 1 : 0);
    const sy = Math.sin(yaw);
    const cy = Math.cos(yaw);
    let x = -sy * fwd + cy * strafe;
    let z = -cy * fwd - sy * strafe;
    const len = Math.hypot(x, z);
    if (len > 1) {
      x /= len;
      z /= len;
    }
    const sneak = input.isDown('ShiftLeft') || input.isDown('ShiftRight');
    this.wish.x = x;
    this.wish.z = z;
    this.wish.speed = input.sprint ? SPRINT_SPEED : sneak ? SNEAK_SPEED : WALK_SPEED;
  }

  private step(h: number, input: Input, eye: Vector3, world: WalkWorld): void {
    const ground = world.groundHeight(eye.x, eye.z);
    if (ground === null) {
      // Terrain not loaded here yet: wait in place.
      this.velocity.set(0, 0, 0);
      return;
    }
    const v = this.velocity;
    const depth = SEA_LEVEL - ground;
    this.swimming = depth > SWIM_DEPTH && eye.y < SEA_LEVEL + FLOAT_EYE + 0.5;

    // Ground slope from the exact surface around the feet.
    const e = 0.4;
    const gx = ((world.groundHeight(eye.x + e, eye.z) ?? ground) - (world.groundHeight(eye.x - e, eye.z) ?? ground)) / (2 * e);
    const gz = ((world.groundHeight(eye.x, eye.z + e) ?? ground) - (world.groundHeight(eye.x, eye.z - e) ?? ground)) / (2 * e);
    const gl = Math.hypot(gx, gz);
    const scramble = gl > SCRAMBLE_SLOPE;
    const steep = gl > MAX_WALK_SLOPE;

    // --- horizontal ---
    let wx = this.wish.x;
    let wz = this.wish.z;
    let speed = this.wish.speed;
    let accel = this.grounded ? GROUND_ACCEL : AIR_ACCEL;
    if (this.swimming) {
      speed = input.sprint ? SWIM_SPRINT_SPEED : SWIM_SPEED;
      accel = WATER_ACCEL;
    } else if (depth > 0.2 && eye.y - EYE_HEIGHT < SEA_LEVEL) {
      // Wading slows you down the deeper it gets.
      speed *= 1 - 0.5 * Math.min(1, depth / SWIM_DEPTH);
    }
    if (this.grounded && scramble) {
      // Steep ground: the uphill part of the motion slows with the angle (no
      // sprinting up), down to nothing past the steepest walkable slope.
      // Across and down the slope stays at full speed.
      const up = (wx * gx + wz * gz) / gl;
      if (up > 0) {
        let keep = 0;
        if (!steep) {
          const t = (Math.atan(gl) - Math.atan(SCRAMBLE_SLOPE)) / (Math.atan(MAX_WALK_SLOPE) - Math.atan(SCRAMBLE_SLOPE));
          keep = ((1 - (1 - SCRAMBLE_MIN_SPEED) * t) * Math.min(speed, WALK_SPEED)) / speed;
        }
        wx -= ((1 - keep) * up * gx) / gl;
        wz -= ((1 - keep) * up * gz) / gl;
      }
      if (steep) accel = AIR_ACCEL;
    }
    const tx = wx * speed - v.x;
    const tz = wz * speed - v.z;
    const tl = Math.hypot(tx, tz);
    const dv = accel * h;
    if (tl <= dv) {
      v.x += tx;
      v.z += tz;
    } else {
      v.x += (tx / tl) * dv;
      v.z += (tz / tl) * dv;
    }

    // --- vertical ---
    if (this.swimming) {
      // Buoyancy holds the head at the surface; Space swims up, Shift dives.
      const diving = input.isDown('ShiftLeft') || input.isDown('ShiftRight');
      let ay = diving ? -10 : (SEA_LEVEL + FLOAT_EYE - eye.y) * 14 - v.y * 5;
      if (input.isDown('Space')) ay += 12;
      v.y = Math.max(-4, Math.min(4, v.y + ay * h));
      this.grounded = false;
    } else {
      if (this.jumpQueued && this.grounded && !scramble) {
        v.y = JUMP_SPEED;
        this.grounded = false;
        this.jumpQueued = false;
      }
      if (!this.grounded) v.y = Math.max(-MAX_FALL_SPEED, v.y - GRAVITY * h);
      if (eye.y - EYE_HEIGHT < SEA_LEVEL) v.y *= 1 - Math.min(1, 3 * h); // water drag
    }

    eye.x += v.x * h;
    eye.y += v.y * h;
    eye.z += v.z * h;
    this.pushOutOfObstacles(eye);
    this.pushOutOfBoxes(eye);

    // --- ground contact ---
    const g2 = world.groundHeight(eye.x, eye.z) ?? ground;
    const feet = eye.y - EYE_HEIGHT;
    if (feet <= g2) {
      eye.y = g2 + EYE_HEIGHT;
      if (steep) {
        // Slide: keep only the motion along the slope (gravity then pulls downhill).
        const nl = Math.sqrt(gx * gx + 1 + gz * gz);
        const nx = -gx / nl;
        const ny = 1 / nl;
        const nz = -gz / nl;
        const into = v.x * nx + v.y * ny + v.z * nz;
        if (into < 0) {
          v.x -= into * nx;
          v.y -= into * ny;
          v.z -= into * nz;
        }
        // Some friction: a slide, not a free fall.
        v.multiplyScalar(1 - Math.min(1, SLIDE_FRICTION * h));
        this.grounded = false;
      } else {
        if (v.y < 0) v.y = 0;
        this.grounded = true;
      }
    } else if (this.grounded && !steep && v.y <= 0 && feet - g2 < SNAP_DOWN) {
      // Walking down a slope: stay on the ground instead of skipping off it.
      eye.y = g2 + EYE_HEIGHT;
      v.y = 0;
    } else {
      this.grounded = false;
    }
  }

  /** Circles (trunks, boulders) push the player out sideways and absorb the velocity into them. */
  private pushOutOfObstacles(eye: Vector3): void {
    const o = this.obstacleData;
    for (let i = 0; i < this.obstacleCount; i++) {
      const dx = eye.x - o[i * 3];
      const dz = eye.z - o[i * 3 + 1];
      const min = o[i * 3 + 2] + PLAYER_RADIUS;
      const d2 = dx * dx + dz * dz;
      if (d2 >= min * min) continue;
      const d = Math.sqrt(d2) || 1e-6;
      const nx = dx / d;
      const nz = dz / d;
      eye.x += nx * (min - d);
      eye.z += nz * (min - d);
      const into = this.velocity.x * nx + this.velocity.z * nz;
      if (into < 0) {
        this.velocity.x -= into * nx;
        this.velocity.z -= into * nz;
      }
    }
  }

  /**
   * Walls, windows and furniture: oriented boxes push the player out of
   * their footprint while the body overlaps their height range, and absorb
   * the velocity into them.
   */
  private pushOutOfBoxes(eye: Vector3): void {
    const o = this.boxData;
    const R = PLAYER_RADIUS;
    for (let i = 0; i < this.boxCount; i++) {
      const k = i * BOX_STRIDE;
      const feet = eye.y - EYE_HEIGHT;
      if (feet >= o[k + 7] || feet + BODY_HEIGHT <= o[k + 6]) continue;
      const ax = o[k + 2];
      const az = o[k + 3];
      const ha = o[k + 4];
      const hb = o[k + 5];
      const dx = eye.x - o[k];
      const dz = eye.z - o[k + 1];
      const a = dx * ax + dz * az;
      const b = -dx * az + dz * ax;
      const ea = a - Math.max(-ha, Math.min(ha, a));
      const eb = b - Math.max(-hb, Math.min(hb, b));
      const d2 = ea * ea + eb * eb;
      if (d2 >= R * R) continue;
      let na: number;
      let nb: number;
      let push: number;
      if (d2 > 1e-12) {
        const d = Math.sqrt(d2);
        na = ea / d;
        nb = eb / d;
        push = R - d;
      } else {
        // Centre inside the box: out through the nearest side.
        const pa = ha - Math.abs(a);
        const pb = hb - Math.abs(b);
        if (pa < pb) {
          na = a < 0 ? -1 : 1;
          nb = 0;
          push = pa + R;
        } else {
          na = 0;
          nb = b < 0 ? -1 : 1;
          push = pb + R;
        }
      }
      const nx = na * ax - nb * az;
      const nz = na * az + nb * ax;
      eye.x += nx * push;
      eye.z += nz * push;
      const into = this.velocity.x * nx + this.velocity.z * nz;
      if (into < 0) {
        this.velocity.x -= into * nx;
        this.velocity.z -= into * nz;
      }
    }
  }
}
