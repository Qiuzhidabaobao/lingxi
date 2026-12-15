import React from 'react'
import { CH } from '@shared/types'
import ReactDOM from 'react-dom/client'
import { ConfigProvider, App as AntdApp } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import App from './App'
import ScreenshotOverlay from './features/screenshot/ScreenshotOverlay'
import './styles.css'

// 主进程用 ?screenshot=1 打开截图覆盖层窗口，其余情况正常加载主界面
const isScreenshot = new URLSearchParams(window.location.search).get('screenshot') === '1'

if (!isScreenshot && PerformanceObserver.supportedEntryTypes.includes('longtask')) {
  let nextReport = 0
  const observer = new PerformanceObserver((list) => {
    if (document.hidden || performance.now() < nextReport) return
    const worst = list.getEntries().reduce((ms, entry) => Math.max(ms, entry.duration), 0)
    if (worst < 120) return
    nextReport = performance.now() + 5000
    void window.api.invoke(CH.appLongTask, worst).catch(() => undefined)
  })
  observer.observe({ type: 'longtask' })
}

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <ConfigProvider locale={zhCN}>
      <AntdApp>
        {isScreenshot ? <ScreenshotOverlay /> : <App />}
      </AntdApp>
    </ConfigProvider>
  </React.StrictMode>
)
