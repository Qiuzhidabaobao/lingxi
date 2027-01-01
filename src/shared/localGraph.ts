// Only data is imported. Do not forward arbitrary third party or network nodes.
export type Graph=Record<string,{class_type:string;inputs:Record<string,any>;_meta?:{title:string}}>
export type Params={model:string;digest?:string;positive:string;negative:string;seed:number;steps:number;cfg:number;width:number;height:number;denoise:number;count:number;loras:{name:string;weight:number}[];mode:string;upscale:string;sampler:string;scheduler:string;control?:string;strength?:number}
export const defaults:Params={model:'',positive:'',negative:'',seed:-1,steps:24,cfg:7,width:512,height:512,denoise:.65,count:1,loras:[],mode:'文生图',upscale:'',sampler:'euler',scheduler:'normal'}
export const categories=['checkpoints','loras','diffusion_models','vae','text_encoders','controlnet','clip_vision','upscale_models','embeddings','segmentation','llm']
export type Entry={key:string;root?:string;kind:string;name:string;size:number;arch:string;hash?:string;ready?:boolean;meta?:string;issue?:string}
export const files:Record<string,string>={ckpt_name:'checkpoints',lora_name:'loras',unet_name:'diffusion_models',vae_name:'vae',clip_name:'text_encoders',clip_name1:'text_encoders',clip_name2:'text_encoders',control_net_name:'controlnet',model_name:'upscale_models',clip_vision:'clip_vision'}
export const allowed=new Set(('CheckpointLoaderSimple LoraLoader LoraLoaderModelOnly EmptyLatentImage EmptySD3LatentImage CLIPTextEncode CLIPTextEncodeSDXL CLIPSetLastLayer KSampler KSamplerAdvanced VAEDecode VAEEncode VAEEncodeForInpaint VAEDecodeTiled VAEEncodeTiled SetLatentNoiseMask ImageToMask LoadImage SaveImage PreviewImage LoadImageMask ControlNetLoader ControlNetApply ControlNetApplyAdvanced UNETLoader VAELoader CLIPLoader DualCLIPLoader TripleCLIPLoader FluxGuidance ModelSamplingFlux ModelSamplingSD3 UpscaleModelLoader ImageUpscaleWithModel ImageScale ImageScaleBy ImageCrop ImageBatch ImageBlend ImagePadForOutpaint ImageCompositeMasked InvertMask GrowMask FeatherMask MaskToImage JoinImageWithAlpha ImageInvert ConditioningZeroOut ConditioningCombine ConditioningConcat ConditioningSetArea ConditioningSetMask CLIPVisionLoader CLIPVisionEncode StyleModelLoader StyleModelApply Canny LatentUpscale LatentUpscaleBy RepeatLatentBatch LatentComposite').split(' '))
export function standard(p:Params):Graph{
 const g:Graph={}
 function put(id:string,class_type:string,inputs:any){g[id]={class_type,inputs};return [id,0]}
 const output=(images:any)=>put('9','PreviewImage',{images})
 if(p.mode==='高清放大'){
   output(put('10','ImageUpscaleWithModel',{upscale_model:put('11','UpscaleModelLoader',{model_name:p.upscale}),image:put('12','LoadImage',{image:'@source'})}))
   return g
 }
 let model=put('4','CheckpointLoaderSimple',{ckpt_name:p.model}),clip=['4',1],vae=['4',2]
 for(const [i,l] of p.loras.entries()){
   const id=String(i+20)
   model=put(id,'LoraLoader',{model,clip,lora_name:l.name,strength_model:l.weight,strength_clip:l.weight});clip=[id,1]
 }
 let positive=put('6','CLIPTextEncode',{clip,text:p.positive}),negative=put('7','CLIPTextEncode',{clip,text:p.negative})
 if(p.control){
   positive=put('15','ControlNetApplyAdvanced',{positive,negative,control_net:put('16','ControlNetLoader',{control_net_name:p.control}),image:put('17','LoadImage',{image:'@guide'}),strength:p.strength??.8,start_percent:0,end_percent:1})
   negative=['15',1]
 }
 const text=p.mode==='文生图'
 let latent=text?put('5','EmptyLatentImage',{width:p.width,height:p.height,batch_size:1}):put('5','VAEEncode',{pixels:put('12','LoadImage',{image:'@source'}),vae})
 if(!text&&p.mode!=='参考生图'){
   const mask=put('14','ImageToMask',{image:put('13','LoadImage',{image:'@mask'}),channel:'red'})
   latent=put('18','SetLatentNoiseMask',{samples:latent,mask})
 }
 const samples=put('3','KSampler',{model,positive,negative,latent_image:latent,seed:p.seed,steps:p.steps,cfg:p.cfg,sampler_name:p.sampler,scheduler:p.scheduler,denoise:text?1:p.denoise})
 output(put('8','VAEDecode',{samples,vae}))
 return g
}
export const token=/^@(source|mask|guide|ref[0-9]{1,2})$/
export function checkGraph(g:Graph,info?:any){
 if(!g||typeof g!=='object'||Array.isArray(g)||!Object.keys(g).length||Object.keys(g).length>128)throw Error('工作流需包含 1 至 128 个节点')
 const errors=new Set<string>(),done=new Set<string>(),path=new Set<string>()
 let outputs=0
 function visit(id:string){
   if(done.has(id))return
   if(path.has(id))throw Error('节点连线形成循环')
   const n=g[id]
   if(!/^\d{1,12}$/.test(id)||!n||!n.inputs||typeof n.inputs!=='object'||Array.isArray(n.inputs))throw Error('无效的工作流节点 '+id)
   path.add(id)
   const type=n.class_type
   if(!allowed.has(type))errors.add('未授权节点 '+type)
   else if(info&&!info[type])errors.add('本机缺少节点 '+type)
   if(type==='SaveImage'||type==='PreviewImage')outputs++
   for(const [k,v] of Object.entries(n.inputs)){
     if(!/^[\w. -]{1,80}$/.test(k)||['__proto__','constructor','prototype'].includes(k))throw Error('非法参数名')
     if(Array.isArray(v)){
       if(v.length!==2||typeof v[0]!=='string'||!Number.isInteger(v[1])||v[1]<0||v[1]>128)throw Error('连线无效 '+id)
       visit(v[0]);continue
     }
     if(!['string','number','boolean'].includes(typeof v)||String(v).length>32768)throw Error('参数无效 '+k)
     if(Object.hasOwn(files,k)&&typeof v==='string'){
       if(!v||/^[\\/]|:|(^|[\\/])\.\.([\\/]|$)/.test(v))errors.add('请选择本机模型 '+k)
       const list=info?.[type]?.input?.required?.[k]?.[0]
       if(Array.isArray(list)&&!list.includes(v))errors.add('服务缺少模型 '+v)
     }
     if(k==='image'&&type.startsWith('LoadImage')&&!token.test(v))errors.add('图片须指定 @source、@mask、@guide 或 @ref0 等本次输入')
     if(['width','height','batch_size','steps','amount','scale_by'].includes(k)&&(!Number.isFinite(v)||v<0||v>({batch_size:8,steps:150,amount:8,scale_by:8}[k]??4096)))errors.add('数值超出范围 '+k)
   }
   if(type.startsWith('LoadImage')&&!token.test(n.inputs.image))errors.add('请为图片节点选择本次输入')
   path.delete(id);done.add(id)
 }
 for(const id of Object.keys(g))visit(id)
 if(!outputs)errors.add('缺少图片输出节点')
 if(errors.size)throw Error([...errors].join('，'))
}
// Normalize a core LiteGraph export with the node input order reported by this server.
export function importGraph(raw:any,info:any):Graph{
 if(!Array.isArray(raw?.nodes))return raw?.prompt??raw
 const g:Graph={}
 for(const n of raw.nodes){
   if(n.mode===2||n.type==='Note')continue
   const spec=info?.[n.type]?.input
   if(!spec||!allowed.has(n.type))throw Error('未支持的节点 '+n.type+'，请使用兼容的 API 工作流')
   const inputs:Record<string,any>={},widgets=[...(n.widgets_values??[])]
   for(const [key,val] of Object.entries({...spec.required,...spec.optional}) as [string,any][]){
     const pin=n.inputs?.find((p:any)=>p.name===key)
     const link=pin?.link!=null?raw.links.find((x:any)=>x[0]===pin.link):null
     const value=Array.isArray(val[0])||['COMBO','INT','FLOAT','STRING','BOOLEAN'].includes(val[0])
     if(value&&(!link||pin.widget)&&widgets.length){
       inputs[key]=widgets.shift()
       if(['seed','noise_seed'].includes(key)&&['randomize','increment','decrement','fixed'].includes(widgets[0]))widgets.shift()
     }
     if(link)inputs[key]=[String(link[1]),link[2]]
   }
   if(!/^\d+$/.test(String(n.id)))throw Error('节点编号无效')
   g[n.id]={class_type:n.type,inputs}
 }
 return g
}
