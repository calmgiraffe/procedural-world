export interface HudInfo {
  fps: number;
  frameMs: number;
  seed: number;
  x: number;
  y: number;
  z: number;
  biome: string;
  timeOfDay: number;
  timeSpeed: number;
  mode: string;
  speed: number;
  chunksLoaded: number;
  chunksPending: number;
  drawCalls: number;
  triangles: number;
}

function formatTime(hours: number): string {
  const total = Math.floor(hours * 60) % (24 * 60);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function formatCount(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

/** Small text overlay in the top-left corner, refreshed 4 times per second. */
export class Hud {
  private readonly el: HTMLPreElement;
  private lastUpdate = -Infinity;

  constructor(parent: HTMLElement) {
    this.el = document.createElement('pre');
    this.el.id = 'hud';
    parent.appendChild(this.el);
  }

  set visible(v: boolean) {
    this.el.style.display = v ? '' : 'none';
  }

  update(now: number, info: HudInfo): void {
    if (now - this.lastUpdate < 250) return;
    this.lastUpdate = now;
    const speedLabel = info.timeSpeed > 1.5 ? `  x${Math.round(info.timeSpeed)}` : '';
    this.el.textContent = [
      `FPS   ${info.fps.toFixed(0).padStart(3)}  (${info.frameMs.toFixed(1)} ms)`,
      `Seed  ${info.seed}`,
      `Pos   ${info.x.toFixed(0)}, ${info.y.toFixed(0)}, ${info.z.toFixed(0)}`,
      `Biome ${info.biome}`,
      `Time  ${formatTime(info.timeOfDay)}${speedLabel}`,
      `Mode  ${info.mode}  ${info.speed.toFixed(0)} m/s`,
      `Chunk ${info.chunksLoaded} loaded, ${info.chunksPending} queued`,
      `Draw  ${info.drawCalls} calls, ${formatCount(info.triangles)} tris`,
    ].join('\n');
  }
}
