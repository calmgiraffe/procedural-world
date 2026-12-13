/**
 * Keyboard + pointer-lock mouse input.
 *
 * Keys are tracked by `KeyboardEvent.code` (physical key), so bindings work
 * regardless of keyboard layout or active IME.
 */

/** Codes whose browser default action we suppress (page scroll, Ctrl+S, ...). */
const CAPTURED_CODES = new Set([
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyG', 'KeyR', 'KeyT', 'KeyF', 'KeyH',
  'Space', 'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
]);

export class Input {
  private readonly down = new Set<string>();
  private readonly pressed = new Set<string>();
  private mouseX = 0;
  private mouseY = 0;
  private wheelDelta = 0;
  private lockListeners: ((locked: boolean) => void)[] = [];
  private readonly target: HTMLElement;

  constructor(target: HTMLElement) {
    this.target = target;
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
    document.addEventListener('mousemove', this.onMouseMove);
    document.addEventListener('pointerlockchange', this.onLockChange);
    target.addEventListener('wheel', this.onWheel, { passive: false });
  }

  get locked(): boolean {
    return document.pointerLockElement === this.target;
  }

  onLockChanged(cb: (locked: boolean) => void): void {
    this.lockListeners.push(cb);
  }

  requestLock(): void {
    if (this.locked) return;
    // `unadjustedMovement` gives raw mouse deltas where supported.
    const request = this.target.requestPointerLock({ unadjustedMovement: true });
    if (request instanceof Promise) {
      request.catch(() => {
        const fallback = this.target.requestPointerLock();
        if (fallback instanceof Promise) fallback.catch(() => undefined);
      });
    }
  }

  isDown(code: string): boolean {
    return this.down.has(code);
  }

  /** True once per physical key press (edge-triggered until `endFrame`). */
  wasPressed(code: string): boolean {
    return this.pressed.has(code);
  }

  get sprint(): boolean {
    return this.down.has('ControlLeft') || this.down.has('ControlRight');
  }

  /** Consumes accumulated mouse movement. */
  takeMouse(): { dx: number; dy: number } {
    const d = { dx: this.mouseX, dy: this.mouseY };
    this.mouseX = 0;
    this.mouseY = 0;
    return d;
  }

  takeWheel(): number {
    const w = this.wheelDelta;
    this.wheelDelta = 0;
    return w;
  }

  /** Call at the end of each frame. */
  endFrame(): void {
    this.pressed.clear();
  }

  /** Test hook: simulate holding / releasing a key. */
  setKey(code: string, isDown: boolean): void {
    if (isDown) {
      if (!this.down.has(code)) this.pressed.add(code);
      this.down.add(code);
    } else {
      this.down.delete(code);
    }
  }

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (CAPTURED_CODES.has(e.code)) e.preventDefault();
    if (!e.repeat) this.pressed.add(e.code);
    this.down.add(e.code);
  };

  private readonly onKeyUp = (e: KeyboardEvent): void => {
    this.down.delete(e.code);
  };

  /** Releasing focus never delivers keyup events, so forget all keys. */
  private readonly onBlur = (): void => {
    this.down.clear();
  };

  private readonly onMouseMove = (e: MouseEvent): void => {
    if (!this.locked) return;
    // Some browsers emit a large spurious jump right after locking.
    if (Math.abs(e.movementX) > 400 || Math.abs(e.movementY) > 400) return;
    this.mouseX += e.movementX;
    this.mouseY += e.movementY;
  };

  private readonly onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    this.wheelDelta += Math.sign(e.deltaY);
  };

  private readonly onLockChange = (): void => {
    const locked = this.locked;
    if (!locked) this.down.clear();
    for (const cb of this.lockListeners) cb(locked);
  };
}
