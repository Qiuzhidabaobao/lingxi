declare module 'lcms-wasm' {
  interface LittleCms {
    cmsOpenProfileFromMem(bytes: Uint8Array, length: number): number
    cmsCreate_sRGBProfile(): number
    cmsCreateLab4Profile(): number
    cmsGetColorSpaceASCII(profile: number): string | null
    cmsFormatterForColorspaceOfProfile(profile: number, bytesPerChannel: number, float: 0 | 1): number
    cmsCreateTransform(input: number, inputFormat: number, output: number, outputFormat: number, intent: number, flags: number): number
    cmsDoTransform(transform: number, input: Float32Array, count: number): Float32Array
    cmsDeleteTransform(transform: number): void
    cmsCloseProfile(profile: number): void
  }
  export function instantiate(options?: { wasmBinary: Uint8Array }): Promise<LittleCms>
  export const cmsFLAGS_BLACKPOINTCOMPENSATION: number
}
