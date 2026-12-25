/**
 * AppErrorBoundary — 应用级界面错误恢复页（v0.19.57）
 *
 * 界面渲染异常时给出两个操作：
 * - 「重试显示」：在本边界内重置错误状态，尝试重新渲染（不丢失已保存的会话与登录凭据）
 * - 「重新加载窗口」：整窗重载（renderer reload），彻底重建界面
 *
 * 恢复过程不会删除已保存的会话，也不会清除登录凭据——错误边界只接管渲染，
 * 不触碰任何持久化数据。
 */

import * as React from 'react'
import { AlertTriangle, RotateCw } from 'lucide-react'

interface AppErrorBoundaryProps {
  children: React.ReactNode
}

interface AppErrorBoundaryState {
  hasError: boolean
  errorMessage: string
}

export class AppErrorBoundary extends React.Component<
  AppErrorBoundaryProps,
  AppErrorBoundaryState
> {
  constructor(props: AppErrorBoundaryProps) {
    super(props)
    this.state = { hasError: false, errorMessage: '' }
  }

  static getDerivedStateFromError(error: unknown): AppErrorBoundaryState {
    const msg = error instanceof Error ? error.message : String(error)
    return { hasError: true, errorMessage: msg }
  }

  override componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    console.error('[AppErrorBoundary] 界面渲染异常:', error, info.componentStack)
  }

  /** 重试显示：仅重置错误状态，子树重新挂载。 */
  private handleRetry = (): void => {
    this.setState({ hasError: false, errorMessage: '' })
  }

  /** 重新加载窗口：整窗重载，彻底重建界面。 */
  private handleReloadWindow = (): void => {
    window.location.reload()
  }

  override render(): React.ReactNode {
    if (this.state.hasError) {
      return (
        <div className="flex flex-col items-center justify-center h-full gap-4 text-muted-foreground px-6">
          <AlertTriangle className="size-10 text-destructive/60" />
          <div className="text-center space-y-1.5 max-w-sm">
            <p className="text-sm font-medium text-foreground">界面出现了一点问题</p>
            <p className="text-xs text-muted-foreground leading-relaxed">
              已保存的会话与登录状态不受影响。可重试显示，或重新加载窗口。
            </p>
            <p className="text-[11px] text-muted-foreground/70 max-w-md break-all">
              {this.state.errorMessage}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={this.handleRetry}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-md border border-border bg-background hover:bg-accent transition-colors"
            >
              <RotateCw className="size-3.5" />
              重试显示
            </button>
            <button
              type="button"
              onClick={this.handleReloadWindow}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-md bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
            >
              重新加载窗口
            </button>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}
