type Family={name:string;aliases:string[];primary?:boolean}
let system:Promise<Family[]>|undefined,primary='',stamp=0
export const currentFont=()=>primary
export function localFamilies(refresh=false){
  if(refresh&&Date.now()-stamp>1500)system=undefined
  if(!system){
    stamp=Date.now()
    system=window.api.invoke('designEditor:fonts').then(result=>{
      const res=result as {ok:boolean;data:Family[];error?:string}
      if(!res.ok||!res.data?.length)throw Error(res.error||'没有读取到本机字体')
      primary=(res.data.find(f=>f.primary)??res.data[0]).name
      return [...new Map(res.data.map(row=>[row.name,row])).values()].sort((a,b)=>a.name.localeCompare(b.name,'zh-CN'))
    }).catch(e=>{system=undefined;throw e})
  }
  return system
}
if(typeof window!=='undefined'&&window.api){
  const refresh=()=>void localFamilies(true).catch(()=>{})
  refresh();window.addEventListener('focus',refresh)
}
