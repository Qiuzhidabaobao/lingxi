import {localAI} from './localAI'
import {handleIpc as handleLocal} from './util/ipc'
// 2026-12-01 · 0.28.2 校验主窗口 IPC 并在迁移期间暂停业务请求。
import { app, shell, BrowserWindow, session, dialog, protocol } from 'electron'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { ensureDirSync, existsSync } from 'fs-extra'
import {projectLink} from './designDocuments/projectLink'
import {safeStorage,type IpcMainInvokeEvent} from 'electron'
import {startStudioWelcome} from './designDocuments/studioWelcome'
import {isProjectRegularFile,resolveProjectFile} from './util/security'
import { initStore, store } from './store'
import { registerCommonIpc } from './common'
import { registerAllFeatures } from './features'
import { cancelUpdateQuit, launchPendingUpdate } from './update'
import { stopMcpServer, syncMcpServer } from './mcp'
import { registerWindowIpc } from './window'
import { migrateLegacyDataDir, migrateLegacyPointer } from './config'
import { runAutoCleanIfDue } from './settings'
import { closeAllPropertiesWatch } from './properties'
import {nativeImage as aiNative} from 'electron'
import { handleCanvasProtocol,studioCanvasFile } from './canvas'
import { PHOTO_PROTOCOL } from '@shared/photoSource'
import { handlePhotoProtocol } from './files/photoProtocol'
import { handleBrandProtocol } from './brand'
import { registerScreenshotIpc } from './screenshot'
import { refreshGlobalCanvasShortcuts, registerShortcutIpc, unregisterGlobalCanvasShortcuts } from './shortcuts'
import { cancelPendingQuit, destroyTray, isTrayActive, setupTray, showMainWindow } from './tray'
import { setMainWindow } from './window/state'
import { CANVAS_PROTOCOL, BRAND_PROTOCOL } from '@shared/types'
import { flushLogQueueSync, initLogger, logError, logInfo } from '@/util/logger'
import { disposeEncodeWindow } from './media/encode'
import { isSafeExternalUrl } from '@/util/security'
import { monitorResponsiveness, setIpcOwner, waitForStorageMigration } from '@/util/ipc'

// 自定义协议必须在 app ready 之前注册为特权协议，渲染进程才能用 <img>/<video> 加载本地素材。
// 只放行标准 / 安全协议，不绕过 CSP；真正的文件路径校验在各自的 protocol handler 内完成。
protocol.registerSchemesAsPrivileged([
  {
    scheme: CANVAS_PROTOCOL,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
  },
  {
    scheme: PHOTO_PROTOCOL,
    privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true }
  },
  {
    scheme: BRAND_PROTOCOL,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
  }
])

let mainWindow: BrowserWindow | null = null

/**
 * 解析便携版根目录（数据存放位置），非便携模式返回 null。
 * 两种便携形态都支持：
 * 1. electron-builder 的 portable 单文件版：启动器注入 PORTABLE_EXECUTABLE_DIR；
 * 2. ZIP 免安装版：exe 同目录放一个 `portable.txt` 标记文件（内容随意），避免安装版误用。
 */
function resolvePortableDir(): string | null {
  const fromEnv = process.env['PORTABLE_EXECUTABLE_DIR']
  if (fromEnv) return fromEnv
  try {
    const exeDir = dirname(app.getPath('exe'))
    if (existsSync(join(exeDir, 'portable.txt'))) return exeDir
  } catch {
    /* 取不到 exe 路径时按非便携处理 */
  }
  return null
}

/**
 * 便携版 userData 重定向：把 Electron 的运行时数据（Cache / GPU 缓存等）指到
 * exe 同目录的「灵析管理-data」。业务数据默认在「<userData>/数据」（见 config.ts），
 * 这里只处理 Chromium 自己的缓存，避免写到目标机器的 %APPDATA%。
 * 两种便携形态都支持：单文件便携版（PORTABLE_EXECUTABLE_DIR）与 ZIP 版（portable.txt 标记）。
 */
function applyPortableDataDir(): void {
  const portableDir = resolvePortableDir()
  if (!portableDir) return
  try {
    const dataDir = join(portableDir, '灵析管理-data')
    ensureDirSync(dataDir)
    app.setPath('userData', dataDir)
  } catch (err) {
    logError('便携版运行时目录设置失败，回退默认位置', err)
  }
}

// 必须在 initLogger / initStore 之前执行：日志与 db.json 都依赖 userData
applyPortableDataDir()

/**
 * 单实例锁：多开实例会同时读写同一个 db.json，放大数据覆盖 / 损坏风险。
 * 第二个实例直接退出，并把已有窗口拉到前台。
 * 必须在 userData 重定向之后申请，保证便携版锁文件跟数据在同一位置。
 */
const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  })
}

// 日志尽早初始化，保证启动阶段（含 app ready 之前）的异常也能落盘
initLogger()

process.on('uncaughtException', (err) => {
  logError('主进程未捕获异常', err)
})

process.on('unhandledRejection', (reason) => {
  logError('主进程未处理的 Promise 拒绝', reason)
})

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 1080,
    minHeight: 660,
    show: false,
    autoHideMenuBar: true,
    title: '灵析管理',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      // 渲染进程只通过 preload 的 IPC 桥访问主进程，开启沙箱不影响现有功能
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false
    }
  })

  mainWindow.on('ready-to-show', () => mainWindow?.show())
  // 截图覆盖层 / 全局快捷键要把结果送回主窗口，统一走 window/state 的单例。
  setMainWindow(mainWindow)
  mainWindow.on('closed', () => {
    setMainWindow(null)
    mainWindow = null
  })

  const webContents = mainWindow.webContents
  // The editor handles dirty documents in its own dialog. A tray quit may have hidden the window.
  webContents.on('will-prevent-unload', () => {
    if (!mainWindow) return
    cancelPendingQuit()
    cancelUpdateQuit()
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  })

  // 只允许 http/https/mailto 交给系统浏览器；其余 scheme 一律拒绝
  webContents.setWindowOpenHandler((details) => {
    if (isSafeExternalUrl(details.url)) {
      void shell.openExternal(details.url)
    }
    return { action: 'deny' }
  })

  // 开发模式才允许 HMR 地址；打包后即使环境变量被设置，也绝不加载远程页面
  const devUrl = !app.isPackaged ? process.env['ELECTRON_RENDERER_URL'] : undefined
  const rendererEntry = join(__dirname, '../renderer/index.html')
  const isAppUrl = (url: string): boolean => {
    try {
      const target = new URL(url)
      if (devUrl && target.origin === new URL(devUrl).origin) return true
      if (target.protocol !== 'file:') return false
      const targetPath = fileURLToPath(target)
      return process.platform === 'win32'
        ? targetPath.toLowerCase() === rendererEntry.toLowerCase()
        : targetPath === rendererEntry
    } catch {
      return false
    }
  }
  setIpcOwner(webContents, isAppUrl)
  // 阻止窗口被导航到外部页面（远程页面同样会拿到 preload 暴露的 IPC 能力）
  webContents.on('will-navigate', (details) => {
    if (!isAppUrl(details.url)) details.preventDefault()
  })

  if (devUrl) {
    mainWindow.loadURL(devUrl)
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

/** 数据库损坏 / 从备份恢复时提示用户，避免静默把问题掩盖过去。 */
function showStoreWarning(): void {
  const warning = store.loadWarning
  if (!warning || !mainWindow) return
  setTimeout(() => {
    if (!mainWindow) return
    void dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: '数据文件异常',
      message: '数据库加载时发现问题',
      detail: warning,
      buttons: ['知道了'],
      noLink: true
    })
  }, 800)
}

if (gotSingleInstanceLock) {
  app.whenReady().then(() => {
    logInfo('应用启动', {
      version: app.getVersion(),
      electron: process.versions.electron,
      platform: process.platform,
      arch: process.arch,
      userData: app.getPath('userData')
    })
    // 软件改名后的兼容：先把旧 userData 里的「数据位置指针」搬过来，
    // 再把旧默认数据目录搬到新的 <userData>/数据（仅在用户没自定义位置时）
    migrateLegacyPointer()
    migrateLegacyDataDir()
    initStore()
    handleLocal('lingxi:local-ai',async (_event,op:string,q:unknown)=>{
      try{
        if(op==='reference'){
          const {project,id}=q as {project:string;id:string}
          if(!store.data.projects.some(p=>p.id===project)||!/^[-a-z0-9_]{1,80}$/i.test(id))throw Error('找不到参考图片')
          const image=aiNative.createFromPath(studioCanvasFile(project,id))
          if(image.isEmpty())throw Error('无法读取参考图，请改用 PNG 或 JPEG')
          const {width,height}=image.getSize()
          return {ok:true,data:(Math.max(width,height)>1536?image.resize(width>=height?{width:1536}:{height:1536}):image).toDataURL()}
        }
        return {ok:true,data:await localAI(op,q)}
      }catch(e){return {ok:false,error:e instanceof Error?e.message:String(e)}}
    })
    const attached=new Map<string,Awaited<ReturnType<typeof projectLink>>>()
    let approving=false
    app.once('will-quit',()=>{for(const bridge of attached.values())bridge.close()})
    void startStudioWelcome(app.getPath('appData'),()=>{
      if(waitForStorageMigration())throw Error('数据迁移中，请稍后刷新')
      return store.data
    },(project,file)=>{
      const path=resolveProjectFile(project.rootPath,file.relativePath)
      return path&&isProjectRegularFile(project.rootPath,path)?path:null
    },async(p,client,resume)=>{
      const win=mainWindow
      if(!win||win.isDestroyed()||approving)throw Error('管理器忙，请稍后重试')
      const key=JSON.stringify([p.id,p.rootPath,client])
      let bridge=attached.get(key)
      if(!bridge){
        let valid=false
        if(resume&&typeof resume==='string')try{
          const [scope,until]=JSON.parse(safeStorage.decryptString(Buffer.from(resume,'base64')))
          valid=scope===key&&until>Date.now()
        }catch{}
        if(!valid){
          if(resume)throw Error('会话已过期，请重新连接')
          approving=true
          try{
            win.show()
            const result=await dialog.showMessageBox(win,{type:'question',title:'编辑器项目联动',buttons:['取消','连接项目'],defaultId:0,cancelId:0,
              message:'允许本机编辑器访问并修改「'+p.name+'」？',detail:p.rootPath+'\\n仅在你刚刚发起连接时允许。此编辑器会话可访问项目文件、品牌资产、报价和交付。'})
            if(result.response!==1)throw Error('已取消连接')
          }finally{approving=false}
        }
        if(store.getProjectRoot(p.id)!==p.rootPath||win.isDestroyed()||waitForStorageMigration())throw Error('项目已变化')
        bridge=await projectLink({sender:win.webContents} as IpcMainInvokeEvent,p.id)
        attached.set(key,bridge)
      }
      const ticket=safeStorage.isEncryptionAvailable()?safeStorage.encryptString(JSON.stringify([key,Date.now()+86400000])).toString('base64'):undefined
      return {env:bridge.env,resume:ticket}
    }).then(stop=>{if(stop)app.once('will-quit',stop)} ).catch(e=>logError('编辑器欢迎页连接不可用',e))
    monitorResponsiveness()
    // 默认拒绝所有网页权限请求（摄像头 / 麦克风 / 通知 / 定位等），只放行复制到剪贴板
    const allowedPermissions = new Set(['clipboard-sanitized-write'])
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(allowedPermissions.has(permission))
    })
    session.defaultSession.setPermissionCheckHandler((_wc, permission) =>
      allowedPermissions.has(permission)
    )
    // 画布 / 品牌资产的自定义协议：只允许读取当前数据目录内的素材
    protocol.handle(CANVAS_PROTOCOL, handleCanvasProtocol)
    protocol.handle(BRAND_PROTOCOL, handleBrandProtocol)
    protocol.handle(PHOTO_PROTOCOL, handlePhotoProtocol)
    registerCommonIpc()
    registerWindowIpc()
    registerAllFeatures()
    registerScreenshotIpc()
    registerShortcutIpc()
    void syncMcpServer()
    // 启动时按设置执行一次「长时间无操作项目的缩略图」自动清理（内部有 24h 节流）
    runAutoCleanIfDue()
    createWindow()
    // 托盘在主窗口之后初始化：关闭窗口时隐藏到托盘，进程与全局截图键继续存活
    void setupTray()
    // 主窗口创建后再注册系统级截图键，避免启动瞬间截图结果没有窗口可投递
    refreshGlobalCanvasShortcuts()
    showStoreWarning()

    app.on('activate', () => {
      // 已有主窗口（通常是隐藏到托盘）时只显示，没有才新建
      if (mainWindow && !mainWindow.isDestroyed()) {
        showMainWindow()
        return
      }
      createWindow()
      // 新建的主窗口同样要绑定「关闭即隐藏」；托盘已存在时 setupTray 只做绑定
      void setupTray()
    })
  })

  app.on('window-all-closed', () => {
    // 托盘存在时保持后台运行，否则行为与以前一致
    if (process.platform !== 'darwin' && !isTrayActive()) app.quit()
  })
}

/**
 * 退出清理：关闭所有文件监听、把防抖队列里的数据库与日志同步落盘。
 * 用 will-quit + preventDefault 等待异步写入，避免进程先退出导致最后一次修改丢失。
 */
let quitting = false
app.on('will-quit', (event) => {
  if (quitting) return
  event.preventDefault()
  quitting = true
  destroyTray()
  unregisterGlobalCanvasShortcuts()
  closeAllPropertiesWatch()
  // 释放图片编码用的隐藏渲染窗口；失败不影响退出
  void disposeEncodeWindow().catch(() => undefined)
  // 兜底：迁移 / 落盘异常时最多等 8 秒，随后强制退出，避免托盘退出后主进程残留。
  const forceExitTimer = setTimeout(() => {
    logError('退出清理超时，强制结束进程')
    app.exit(0)
  }, 8000)
  void Promise.resolve(waitForStorageMigration())
    .catch((err) => logError('退出前的数据迁移失败', err))
    .then(() => store.flush())
    .catch((err) => logError('退出前保存数据库失败', err))
    .finally(async () => {
      clearTimeout(forceExitTimer)
      store.flushSync()
      try {
        await stopMcpServer()
        await launchPendingUpdate()
      } catch (err) {
        logError('静默更新启动失败', err)
        dialog.showErrorBox('更新未完成', '无法启动安装程序，请重新打开灵析管理检查更新。\n' + String(err))
      }
      flushLogQueueSync()
      // 此时数据已落盘；直接 exit，避免在 will-quit 里再次 quit 被 Electron 挂起。
      app.exit(0)
    })
})
