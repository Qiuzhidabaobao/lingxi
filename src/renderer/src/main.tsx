import React from 'react'
import ReactDOM from 'react-dom/client'
import { ConfigProvider, App as AntdApp } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import App from './App'
import ScreenshotOverlay from './features/screenshot/ScreenshotOverlay'
import './styles.css'

// 主进程用 ?screenshot=1 打开截图覆盖层窗口，其余情况正常加载主界面
const isScreenshot = new URLSearchParams(window.location.search).get('screenshot') === '1'

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <ConfigProvider locale={zhCN}>
      <AntdApp>
        {isScreenshot ? <ScreenshotOverlay /> : <App />}
      </AntdApp>
    </ConfigProvider>
  </React.StrictMode>
)
