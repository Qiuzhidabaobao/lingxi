export type ModelOffer = {
 id:string; title:string; hint:string; repo:string; file:string; name:string
 size:number; sha:string; kind:string; external?:boolean
}

export type DownloadInfo = {
 id:string; title:string; name:string; kind:string; root:string; size:number
 received:number; state:'queued'|'loading'|'checking'|'stopping'|'paused'|'done'|'failed'
 message:string
}

function offer(id:string,title:string,hint:string,kind:string,repo:string,file:string,size:number,sha:string,name=file):ModelOffer{
 return {id,title,hint,repo,file,name,size,sha,kind}
}
const xl='stabilityai/stable-diffusion-xl-base-1.0'
const lightning='AI-ModelScope/SDXL-Lightning'

// Pin the exact public artifact. Network requests are made only after a user action.
export const offers:ModelOffer[]=[
 offer('xl','SDXL 1.0 · 基础','通用视觉探索、包装与场景参考','checkpoints',xl,'sd_xl_base_1.0.safetensors',6938078334,'31e35c80fc4829d14f90153f4c74cd59c90b779f6afe05a74cd6120b893f7e5b'),
 offer('sd15','SD 1.5 · 精简版','较小的基础模型，适合构图草案','checkpoints','AI-ModelScope/stable-diffusion-v1-5','v1-5-pruned-emaonly.safetensors',4265146304,'6ce0161689b3853acaa03779ec93eafe75a02f4ced659bee03f50797806fa2fa'),
 offer('fast','SDXL Lightning · 四步','快速查看多个方向，需按模型说明调整采样参数','checkpoints',lightning,'sdxl_lightning_4step.safetensors',6938040682,'e0d996ee0013e79d9d3561f50fcafb9a17e3ff07b780358e3b66d67932c4d490'),
 offer('offset','SDXL · 明暗对比','配合 SDXL 基础模型探索高反差光影','loras',xl,'sd_xl_offset_example-lora_1.0.safetensors',49553604,'4852686128f953d0277d0793e2f0335352f96a919c9c16a09787d77f55cbdf6f'),
 offer('fast-lora','SDXL Lightning · 四步 LoRA','配合 SDXL 基础模型使用，需调整采样参数','loras',lightning,'sdxl_lightning_4step_lora.safetensors',393854592,'bf56cf2657efb15e465d81402ed481d1e11c4677e4bcce1bc11fe71ad8506b79'),
 offer('canny','SDXL · 边缘控制','需搭配 SDXL、ControlNet 和边缘参考图','controlnet','AI-ModelScope/controlnet-canny-sdxl-1.0','diffusion_pytorch_model.fp16.safetensors',2502139136,'b2e7d3921058a442cc80430d1ec8847f42599c705e2451c95e77cf4dcf8d6c25','controlnet-canny-sdxl-1.0.fp16.safetensors'),
 offer('vae','SDXL · VAE','用于工作流的图像编码与解码','vae','stabilityai/sdxl-vae','sdxl_vae.safetensors',334641164,'63aeecb90ff7bc1c115395962d3e803571385b61938377bc7089b36e81e92e2e'),
 offer('refiner','SDXL · 细节精修','配合基础模型及精修工作流使用','checkpoints','stabilityai/stable-diffusion-xl-refiner-1.0','sd_xl_refiner_1.0.safetensors',6075981930,'7440042bbdc8a24813002c09b6b69b64dc90fded4472613437b7f55f9b7d9c5f')
]
