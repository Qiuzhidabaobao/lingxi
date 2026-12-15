/** A read-only list of this project's snapshots, captured when launching Studio. */
export interface StudioProject {
  source:string
  snapshots:Array<{
    path:string
    versionNo:number
    createdAt:number
    note?:string
    size:number
    sha256?:string
  }>
}
