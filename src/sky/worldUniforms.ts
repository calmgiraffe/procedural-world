import { Color, Texture, Vector2, Vector3, type IUniform } from 'three';
import { LOAD_RADIUS } from '../config.ts';

/**
 * Uniforms used by shaders/world.glsl. One instance is shared by reference
 * by every world material, so updating a value once per frame reaches all of
 * them.
 */
export interface WorldUniforms {
  [name: string]: IUniform;
  uSkyLut: IUniform<Texture>;
  uSunDir: IUniform<Vector3>;
  uSunTransmittance: IUniform<Color>;
  uSunIntensity: IUniform<number>;
  uLightDir: IUniform<Vector3>;
  uLightColor: IUniform<Color>;
  uSkyAmbient: IUniform<Color>;
  uGroundAmbient: IUniform<Color>;
  uFogDensity: IUniform<number>;
  uFogFalloff: IUniform<number>;
  /** Biome haze tint (linear multiplier), applied to the fog and the sky near the horizon. */
  uFogTint: IUniform<Color>;
  uEdgeFade: IUniform<Vector2>;
  uNight: IUniform<number>;
  uTime: IUniform<number>;
  /** 1 while the (real) camera is below sea level: everything is seen through murky water. */
  uUnderwater: IUniform<number>;
  /** 1 while rendering the planar water reflection (mirrored camera below the surface). */
  uReflectionPass: IUniform<number>;
}

/** Fog density at sea level (per meter) before the biome's scale. */
export const FOG_DENSITY = 1 / 9000;

export function createWorldUniforms(): WorldUniforms {
  return {
    uSkyLut: { value: new Texture() },
    uSunDir: { value: new Vector3(0, 1, 0) },
    uSunTransmittance: { value: new Color(1, 1, 1) },
    uSunIntensity: { value: 20 },
    uLightDir: { value: new Vector3(0, 1, 0) },
    uLightColor: { value: new Color(1, 1, 1) },
    uSkyAmbient: { value: new Color(0.2, 0.25, 0.3) },
    uGroundAmbient: { value: new Color(0.05, 0.05, 0.04) },
    uFogDensity: { value: FOG_DENSITY },
    uFogFalloff: { value: 1 / 700 },
    uFogTint: { value: new Color(1, 1, 1) },
    // Chunks load by centre distance, so coverage is only guaranteed out to
    // LOAD_RADIUS minus half a chunk diagonal: finish the fade before that.
    uEdgeFade: { value: new Vector2(LOAD_RADIUS * 0.66, LOAD_RADIUS * 0.92) },
    uNight: { value: 0 },
    uTime: { value: 0 },
    uUnderwater: { value: 0 },
    uReflectionPass: { value: 0 },
  };
}
