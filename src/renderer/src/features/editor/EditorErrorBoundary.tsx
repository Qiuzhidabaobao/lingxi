// 2026-12-20 · 1.5.9 编辑器懒加载与渲染异常时提供可恢复页面，避免整个应用白屏。
import { Component, type ErrorInfo, type ReactNode } from 'react'
import { Button, Result, Space } from 'antd'

interface Props {
  children: ReactNode
  onBack: () => void
}

interface State {
  error?: Error
}

/** 只包住懒加载编辑器：加载失败、资源缺失或渲染抛错时仍能返回文件库。 */
export default class EditorErrorBoundary extends Component<Props, State> {
  state: State = {}

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('编辑器加载失败', error, info.componentStack)
  }

  private readonly reload = (): void => {
    // React.lazy 会缓存失败的 import，重新挂载无法保证恢复；完整重载最可靠。
    window.location.reload()
  }

  render(): ReactNode {
    const error = this.state.error
    if (!error) return this.props.children
    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 24,
          background: '#fff'
        }}
      >
        <Result
          status="error"
          title="编辑器加载失败"
          subTitle="编辑器资源未能加载，或渲染时发生异常。你的项目文件没有被修改。"
          extra={
            <Space>
              <Button type="primary" onClick={this.reload}>
                重新加载应用
              </Button>
              <Button onClick={this.props.onBack}>返回文件库</Button>
            </Space>
          }
        />
      </div>
    )
  }
}
