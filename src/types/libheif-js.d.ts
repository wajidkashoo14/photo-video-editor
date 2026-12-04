/** The parts of libheif-js (LGPL-3.0) used by src/lib/photo/heic.ts. The bundle embeds its WebAssembly. */
declare module "libheif-js/libheif-wasm/libheif-bundle.mjs" {
  export interface HeifImage {
    is_primary(): boolean;
    get_width(): number;
    get_height(): number;
    has_alpha_channel(): boolean;
    is_premultiplied_alpha(): boolean;
    /** Decodes to 8-bit RGBA with rotation, mirroring and crop applied; calls back with null on failure. */
    display(target: { data: Uint8ClampedArray; width: number; height: number }, done: (result: unknown) => void): void;
    free(): void;
  }
  export interface Libheif {
    HeifDecoder: new () => { decode(bytes: Uint8Array): HeifImage[] };
  }
  /** Creates a new, independent instance, synchronously. */
  const factory: () => Libheif;
  export default factory;
}
