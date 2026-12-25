import { Component, type ReactNode } from 'react'
import { Button, Result } from 'antd'

type Props = { children: ReactNode }
type State = { hasError: boolean; message: string }

export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, message: '' }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, message: error?.message || '页面渲染出现异常' }
  }

  render() {
    if (this.state.hasError) {
      return (
        <main className="auth-page">
          <section className="auth-panel">
            <Result
              status="error"
              title="页面加载异常"
              subTitle={this.state.message}
              extra={<Button type="primary" onClick={() => window.location.reload()}>重新加载页面</Button>}
            />
          </section>
        </main>
      )
    }
    return this.props.children
  }
}
