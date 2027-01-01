// Editing estimates only. The thumbnail crop depends on the placement.
export const covers=[
  {id:'douyin',name:'抖音 · 竖屏',w:1080,h:1920,crop:3/4},
  // The canvas differs by placement. Keep the focal area at 4:3 on both, including older wide boards.
  {id:'bili',name:'B站 · 列表 4∶3',w:1920,h:1440,crop:4/3,bottomInset:.18},
  {id:'bili-player',name:'B站 · 播放页 16∶9',w:1920,h:1080,crop:4/3,bottomInset:.18},
  {id:'red',name:'小红书 · 竖版',w:1080,h:1440,crop:3/4},
  {id:'wechat',name:'微信公众号 · 头图',w:900,h:383,crop:1},
  {id:'kuaishou',name:'快手 · 竖屏',w:1080,h:1920,crop:3/4},
  {id:'douyin-home',name:'抖音 · 主页',w:1080,h:1440,crop:3/4},
  {id:'kuaishou-home',name:'快手 · 主页',w:1080,h:1440,crop:3/4},
  {id:'channels',name:'微信视频号',w:1080,h:1920,crop:3/4},
  {id:'youtube',name:'YouTube · 横版',w:3840,h:2160,crop:16/9}
]
export const coverFor=(id?:string)=>covers.find(c=>c.id===id)

// Vector coordinates are points. Screen cover presets are specified in pixels at 96 ppi.
export function pngDimension(points:number,cover?:string,pixelUnits=false){
  return pixelUnits||coverFor(cover)?Math.max(1,Math.round(points*96/72)):Math.ceil(points)
}

export function coverGuide(id:string|undefined,w:number,h:number){
  const c=coverFor(id)
  if(!c||!(w>0&&h>0&&Number.isFinite(w+h)))return
  // Keep a single proportional guide inside the visible crop. Leave room below for metadata.
  const cropX=Math.max(0,(1-c.crop*h/w)/2)
  const cropY=Math.max(0,(1-w/h/c.crop)/2)
  const upper=.06,lower=c.bottomInset??upper
  const left=cropX+(upper+lower)/2*(1-2*cropX)
  const top=cropY+upper*(1-2*cropY)
  const bottom=cropY+lower*(1-2*cropY)
  const ratio=c.crop===1?'1∶1':c.crop===3/4?'3∶4':c.crop===4/3?'4∶3':'16∶9'
  return {...c,ratio,cropX,cropY,left,top,right:left,bottom}
}
