/** Generates the terrain detail texture array off the main thread. */
import { generateDetailTextures } from './detailTextures.ts';

self.onmessage = (event: MessageEvent<{ size: number }>): void => {
  const data = generateDetailTextures(event.data.size);
  self.postMessage({ data }, { transfer: [data.buffer] });
};
