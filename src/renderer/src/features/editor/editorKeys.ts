export const commands=[
 ['文件','新建文档','Ctrl+N'],['文件','打开文件','Ctrl+O'],['文件','保存工程','Ctrl+S'],['文件','另存为','Ctrl+Shift+S'],['文件','关闭文档','Ctrl+W'],
 ['编辑','撤销','Ctrl+Z'],['编辑','重做','Ctrl+Shift+Z'],['编辑','剪切','Ctrl+X'],['编辑','复制','Ctrl+C'],['编辑','粘贴','Ctrl+V'],
 ['编辑','全选','Ctrl+A'],['编辑','编组','Ctrl+G'],['编辑','取消编组','Ctrl+Shift+G'],['编辑','通过拷贝的图层','Ctrl+J'],
 ['编辑','自由变换','Ctrl+T'],['编辑','删除选择','Delete'],['视图','适合画板','Ctrl+0'],['视图','实际大小','Ctrl+1'],
 ['视图','切换面板','Tab'],['视图','图层','F7'],['视图','操作帮助','F1'],['视图','参考网格',"Ctrl+'"],['视图','吸附','Ctrl+U'],
 ['工具','AI 创作','Ctrl+Alt+G'],['工具','选择 / 移动','V'],['工具','直接选择','A'],['工具','画笔','B'],['工具','钢笔','P'],['工具','文字','T'],
 ['工具','吸管','I'],['工具','缩放','Z'],['工具','抓手','H'],['工具','矩形 / 选框','M'],['工具','裁剪','C'],['工具','快速选择','W'],['工具','交换填充与描边','Shift+X'],
 ['图像','颜色设置','Ctrl+Shift+K'],['图像','专业调色','Ctrl+Shift+A'],['图像','液化','Ctrl+Shift+X']
]
export type KeyMap=Record<string,string>
const storageKey='lingxi.editor.shortcuts.1'
export function readKeys():KeyMap{
 try{
   const stored=JSON.parse(localStorage.getItem(storageKey)||'{}')
   return Object.fromEntries(commands.map(([, ,k])=>[k,typeof stored[k]==='string'?stored[k]:k]))
 }catch{return {}}
}
let bindings=readKeys()
export function keyLabel(value?:string){
 if(!value)return ''
 const key=value==='Del'?'Delete':value
 return bindings[key]??value
}
export function saveKeys(next:KeyMap){
 localStorage.setItem(storageKey,JSON.stringify(next));bindings={...next}
 window.dispatchEvent(new Event('lx-keys-changed'))
}
export function keyOf(e:KeyboardEvent){
 const base=e.code.startsWith('Key')?e.code.slice(3):e.code.startsWith('Digit')?e.code.slice(5):
   e.code==='Quote'?"'":e.key.length===1?e.key.toUpperCase():e.key
 return (e.ctrlKey||e.metaKey?'Ctrl+':'')+(e.altKey?'Alt+':'')+(e.shiftKey?'Shift+':'')+base
}
export function conflict(map:KeyMap,original:string,next:string){
 if(!/^(Ctrl\+)?(Alt\+)?(Shift\+)?([A-Z0-9']|F(?:[1-9]|1[0-2])|Tab|Delete)$/.test(next))return '请使用字母、数字或功能键，可搭配 Ctrl、Alt、Shift'
 if(['Ctrl+Y','Ctrl+H','Ctrl+Shift+B','Ctrl+Shift+V','Ctrl+Alt+F','Ctrl+Alt+A','Ctrl+Alt+Shift+W','Ctrl+Alt+Shift+E','Shift+O','Shift+W','Shift+B','Shift+U'].includes(next))return '此组合已用于其他编辑命令'
 if(['Alt+F4','Ctrl+Alt+Delete','Alt+Tab','Ctrl+Shift+Esc'].includes(next))return '此组合由系统保留'
 const taken=commands.find(([, ,key])=>key!==original&&(map[key]||key)===next)
 return taken?'已用于「'+taken[1]+'」':''
}
export function remapKey(e:KeyboardEvent){
 if(!e.isTrusted||e.isComposing||e.defaultPrevented||e.getModifierState('AltGraph'))return
 if(document.querySelector('dialog[open],.lai-shade,.lai-space,.lx-dialog,.lx-source-modal,.lx-shade'))return
 if(e.target instanceof HTMLElement&&e.target.closest('input,textarea,select,[contenteditable=true],[role=textbox]'))return
 const pressed=keyOf(e)
 const original=commands.find(([, ,k])=>bindings[k]===pressed)?.[2]
 if(original===pressed||(!original&&!bindings[pressed]))return
 e.preventDefault();e.stopImmediatePropagation()
 if(!original)return
 const parts=original.split('+'),key=parts.pop()!
 const code=/^[A-Z]$/.test(key)?'Key'+key:/^[0-9]$/.test(key)?'Digit'+key:key==="'"?'Quote':key
 const shiftKey=parts.includes('Shift')
 const mapped=new KeyboardEvent(e.type,{code,key:key.length===1&&!shiftKey?key.toLowerCase():key,
   ctrlKey:parts.includes('Ctrl'),altKey:parts.includes('Alt'),shiftKey,repeat:e.repeat,bubbles:true,cancelable:true})
 ;(e.target||window).dispatchEvent(mapped)
}
import {coverFor} from './coverGuide'
export function defaultCover(){
 try{return coverFor(localStorage.getItem('lx-default-cover')||'')?.id}catch{return undefined}
}
export function boardDefaults():[number,number]{
 try{
   const size=JSON.parse(localStorage.getItem('lx-default-board')||'null')
   if(Array.isArray(size)&&size.length===2&&size.every(n=>Number.isInteger(n)&&n>=1&&n<=16384))return [size[0],size[1]]
 }catch{}
 return [1080,1920]
}
