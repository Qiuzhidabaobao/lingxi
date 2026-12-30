declare module 'pngjs' {
  export const PNG: {
    sync: { write(image:{ width:number; height:number; data:Buffer }, options?:{deflateLevel?:number}): Buffer; read(bytes: Buffer, options?: { checkCRC?: boolean }): { width: number; height: number; data: Buffer } }
  }
}
