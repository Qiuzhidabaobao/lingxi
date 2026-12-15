import { Button, message } from 'antd'
import { api } from '@/api'

export default function StudioButton({id,small=false}:{id:string;small?:boolean}){
  return <Button size={small?'small':'middle'} onClick={async()=>{
    const result=await api.designEditor.launchStudio(id)
    if(!result.ok)message.error(result.error||'无法启动灵析编辑器')
  }}>用灵析编辑器打开</Button>
}
