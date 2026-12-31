import {execFile} from 'node:child_process'
import {join} from 'node:path'

// Only installed families are enumerated. File paths and font bytes stay local.
const inventory=String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName PresentationFramework
$primary=[Windows.SystemFonts]::MessageFontFamily.Source
$zh=[Windows.Markup.XmlLanguage]::GetLanguage('zh-cn')
$rows=foreach($family in [Windows.Media.Fonts]::SystemFontFamilies){
  $local=$family.FamilyNames[$zh]
  if(!$local){$local=$family.Source}
  if(!$local -or $local.StartsWith('@')){continue}
  $aliases=@($family.Source)+@($family.FamilyNames.Values)
  foreach($type in $family.GetTypefaces()){
    $face=$null
    if($type.TryGetGlyphTypeface([ref]$face)){
      $aliases+=@($face.Win32FamilyNames.Values)
    }
  }
  [pscustomobject]@{name=$local;primary=($aliases -contains $primary);aliases=@($aliases|Sort-Object -Unique)}
}
[Console]::Write((ConvertTo-Json -InputObject @($rows) -Depth 3 -Compress))
`
export async function installedFamilies(){
  if(process.platform!=='win32')throw Error('无法读取系统字体')
  const exe=join(process.env.SystemRoot||'C:/Windows','System32/WindowsPowerShell/v1.0/powershell.exe')
  return new Promise<unknown>((resolve,reject)=>execFile(exe,['-NoProfile','-NonInteractive','-Command',inventory],
    {windowsHide:true,timeout:30000,maxBuffer:16*1024*1024,encoding:'utf8'},(err,out)=>{
      try{if(err)throw err;resolve(JSON.parse(out))}catch{reject(Error('无法读取已安装字体，请重试'))}
    }))
}
