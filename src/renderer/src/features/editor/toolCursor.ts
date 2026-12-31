const glyphs:Record<string,string>={
  brush:'<path d="M8 17Q27 -2 29 3Q30 5 15 22ZM14 23Q13 29 2 29C7 25 2 21 9 19Z"/>',
  pencil:'<path d="M3 29L5 21L23 3L29 9L11 27ZM5 21L11 27M20 6L26 12M3 29L6 26"/>',
  pen:'<path d="M3 29L9 12L19 9L23 15L20 24ZM3 29L13 19M17 7L23 2L30 9L25 15Z"/><circle cx="14" cy="18" r="2"/>',
  fill:'<path d="M3 16L15 4L27 16L15 28ZM3 16H27M12 12L6 3M27 20Q20 29 27 29Q33 29 27 20Z"/>',
  quick:'<circle cx="14" cy="14" r="10" stroke-dasharray="4 3"/><path d="M14 9V19M9 14H19"/>',
  subtract:'<circle cx="14" cy="14" r="10" stroke-dasharray="4 3"/><path d="M9 14H19"/>'
}
const cache=new Map<string,string>()
export function toolCursor(tool:string){
  if(!glyphs[tool])return 'crosshair'
  if(!cache.has(tool)){
    const at=tool==='fill'?'27 29':tool==='quick'||tool==='subtract'?'14 14':'3 29'
    const svg='<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" fill="none" stroke-linejoin="round" stroke-linecap="round"><g stroke="white" stroke-width="4">'+glyphs[tool]+'</g><g stroke="#172431" stroke-width="2">'+glyphs[tool]+'</g></svg>'
    cache.set(tool,'url("data:image/svg+xml,'+encodeURIComponent(svg)+'") '+at+', crosshair')
  }
  return cache.get(tool)!
}
