import {covers} from './coverGuide'
type Size=[string,number,number,string?]
const paper:Size[]=[
  ['A0',841,1189],['A1',594,841],['A2',420,594],['A3',297,420],['A4',210,297],
  ['A5',148,210],['A6',105,148],['名片',90,54],['明信片',148,100],['长明信片',197.6,101.6],['三折页',285,210]
]
export const categories=['常用','平台封面','电商设计','打印','手机','网页'] as const
export type Category=typeof categories[number]
export const presetGroups:{category:Category;label:string;unit:'mm'|'px';sizes:Size[]}[]=[
  {category:'常用',label:'常用',unit:'px',sizes:[['竖版海报',1080,1920],['方形',1080,1080],['社交图文',1080,1350],['横版演示',1920,1080]]},
  {category:'平台封面',label:'平台封面 · 含版心参考',unit:'px',sizes:covers.map(c=>[c.name,c.w,c.h,c.id])},
  {category:'电商设计',label:'电商 · 商品主图与 SKU',unit:'px',sizes:[
    ['商品主图',800,800],['高清主图',1200,1200],['超清主图',1500,1500],
    ['竖版主图',750,1000],['服饰长图',800,1200],['白底图',1000,1000],['SKU 规格图',800,800]
  ]},
  {category:'电商设计',label:'电商 · 商品详情页',unit:'px',sizes:[
    ['手机单屏',750,1334],['详情分屏',750,1500],['手机详情页',750,3000],['手机详情长图',750,6000],
    ['手机整页',750,10000],['电脑详情页',790,3000],['宽版详情页',990,3000]
  ]},
  {category:'电商设计',label:'电商 · 店铺与活动',unit:'px',sizes:[
    ['店铺招牌',1920,150],['首页轮播',1920,600],['手机轮播',750,350],['活动横幅',1200,400],['促销海报',750,1000]
  ]},
  {category:'打印',label:'常用打印 · 毫米',unit:'mm',sizes:paper},
  {category:'打印',label:'打印位图 · 按 300 ppi 换算像素',unit:'px',sizes:paper.slice(3).map(([n,w,h])=>[n,Math.round(w*300/25.4),Math.round(h*300/25.4)])},
  {category:'手机',label:'手机页面',unit:'px',sizes:[['手机',360,800],['手机',375,667],['手机',375,812],['手机',390,844],['手机',393,852],['手机',412,915],['手机',430,932],['手机全屏',1080,2400],['iPhone X',1125,2436]]},
  {category:'网页',label:'网页',unit:'px',sizes:[['平板',768,1024],['网页',1280,720],['网页',1366,768],['网页',1440,900],['网页',1536,864],['网页 · 大',1920,1080],['网页',2560,1440]]}
]
export const presets=presetGroups.flatMap(({category,label,unit,sizes})=>sizes.map(([name,w,h,cover])=>({
  cover,category,group:label,key:label+name+w+'x'+h,name,w,h,unit
})))
export type Preset=typeof presets[number]

// Keep the original preset IDs for saved documents and platform-specific guides.
const common=presets.filter(p=>p.category==='常用'||p.name==='A4'&&p.unit==='mm'||p.name==='iPhone X')
export function presetsFor(category:Category){
  return category==='常用'?common:presets.filter(p=>p.category===category)
}

export function sizeTiles(category:Category){
  const bySize=new Map<string,Preset[]>()
  for(const preset of presetsFor(category)){
    const key=preset.w+'x'+preset.h+preset.unit
    const items=bySize.get(key)
    if(items)items.push(preset)
    else bySize.set(key,[preset])
  }
  return Array.from(bySize.values(),items=>{
    const first=items[0]
    const label=first.cover&&items.length>1
      ?items.map(p=>p.name.split(' · ')[0].replace('微信视频号','视频号')).join(' / ')
      :first.category==='打印'&&first.unit==='px'?first.name+' · 300 ppi'
      :items.map(p=>p.name.replace('SKU 规格图','SKU')).join(' / ')
    return {items,label}
  })
}

export function nativeSize(p:Preset,native:'px'|'pt'):[number,number]{
  const dpi=native==='px'?96:72
  const factor=dpi/(p.unit==='mm'?25.4:96)
  const convert=(v:number)=>native==='px'?Math.round(v*factor):+(v*factor).toFixed(5)
  return [convert(p.w),convert(p.h)]
}
export const maxCount=100
export const validCount=(count:number)=>Number.isInteger(count)&&count>=1&&count<=maxCount
