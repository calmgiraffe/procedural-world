const CONTROLS: [string, string][] = [
  ['Mouse', 'look (click to capture, Esc to release)'],
  ['W A S D', 'move'],
  ['Space / Shift', 'up / down (fly) · jump / sneak, dive (walk)'],
  ['Ctrl', 'sprint (hold)'],
  ['Wheel', 'fly speed'],
  ['G', 'toggle fly / walk'],
  ['R', 'new random seed'],
  ['T', 'fast-forward time (hold)'],
  ['F', 'wireframe'],
  ['H', 'hide / show HUD'],
];

/** Click-to-start screen with the control list, plus a loading indicator. */
export class Overlay {
  private readonly root: HTMLDivElement;
  private readonly loading: HTMLDivElement;
  private readonly prompt: HTMLDivElement;

  constructor(parent: HTMLElement, onStart: () => void) {
    this.root = document.createElement('div');
    this.root.id = 'overlay';

    this.prompt = document.createElement('div');
    this.prompt.className = 'panel';
    const title = document.createElement('h1');
    title.textContent = 'Procedural World';
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent = 'Click to explore';
    const table = document.createElement('table');
    for (const [key, what] of CONTROLS) {
      const row = table.insertRow();
      const k = row.insertCell();
      k.className = 'key';
      k.textContent = key;
      row.insertCell().textContent = what;
    }
    this.prompt.append(title, hint, table);

    this.loading = document.createElement('div');
    this.loading.id = 'loading';

    this.root.append(this.prompt, this.loading);
    parent.appendChild(this.root);
    this.root.addEventListener('click', onStart);
  }

  /** Shows the start panel when the pointer is not captured. */
  setLocked(locked: boolean): void {
    this.root.classList.toggle('hidden', locked);
  }

  hideForever(): void {
    this.root.remove();
  }

  /** `progress` in [0, 1]; values >= 1 hide the indicator. */
  setLoading(progress: number): void {
    if (progress >= 1) {
      this.loading.style.display = 'none';
      return;
    }
    this.loading.style.display = '';
    this.loading.textContent = `Generating terrain… ${Math.round(progress * 100)}%`;
  }
}
