import {useEffect,useState} from 'react'
import type { SourcePreview } from '@shared/designEditor'

export type PreviewFrame={url:string;width:number;height:number;thumbnail:boolean}

export function useSourcePreview(source:SourcePreview|undefined,page:number){
  const [state,setState]=useState<{page:number;frame?:PreviewFrame;error?:string}>()
  const [pages,setPages]=useState(1)
  useEffect(()=>{
    if(!source)return
    let disposed=false,local=''
    async function render(){
      if(!source)return
      let url:string|null|undefined
      let thumbnail=false
      if(source.kind==='pdf'){
        const {renderPdfFirstPage}=await import('../../utils/thumb')
        if(disposed)return
        const result=await renderPdfFirstPage(new Uint8Array(source.bytes),{
          checkAiPlaceholder:true,pageNumber:page+1,maxEdge:3840,pages:n=>{if(!disposed)setPages(n)}
        })
        url=result.dataUrl
        if(!url&&page===0){url=source.thumbnail;thumbnail=true}
      }else if(source.kind==='composite'){
        local=URL.createObjectURL(new Blob([new Uint8Array(source.bytes)],{type:'image/png'}))
        url=local
      }else{url=source.url;thumbnail=true}
      if(disposed)return
      if(!url)throw new Error('此画板缺少可用的原稿预览')
      const image=new Image()
      image.src=url
      await image.decode()
      if(!disposed)setState({page,frame:{url,width:image.naturalWidth,height:image.naturalHeight,thumbnail}})
    }
    void render().catch(e=>{if(!disposed)setState({page,error:e instanceof Error?e.message:'预览读取失败'})})
    return ()=>{disposed=true;if(local)URL.revokeObjectURL(local)}
  },[source,page])
  return {pages,...(state?.page===page?state:{})}
}
