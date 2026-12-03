import React from 'react';
import { RefreshCw } from 'lucide-react';

interface ErrorBoundaryProps {
  children: React.ReactNode;
  fallbackTitle?: string;
  onReset?: () => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : '视图渲染出现异常',
    };
  }

  componentDidCatch(error: unknown): void {
    // Keep logs minimal without exposing sensitive data
    console.error('Notion workspace boundary caught error:', error instanceof Error ? error.name : 'Error');
  }

  handleRecover = () => {
    this.setState({ hasError: false, message: '' });
    this.props.onReset?.();
  };

  render() {
    if (this.state.hasError) {
      return (
        <div
          className="h-full w-full flex-1 flex flex-col items-center justify-center p-6 text-center bg-[#FFFFFF] dark:bg-[#202020] text-[#272725] dark:text-[#EBEBEB]"
          style={{ paddingTop: 'calc(var(--safe-top) + 24px)', paddingBottom: 'calc(var(--safe-bottom) + 24px)' }}
        >
          <div className="max-w-[320px] space-y-3">
            <h2 className="text-[17px] font-semibold">
              {this.props.fallbackTitle || '当前视图暂时中断'}
            </h2>
            <p className="text-[13.5px] leading-relaxed text-[#777773] dark:text-[#ABA9A4]">
              你的本地草稿与已保存内容安全无损，点击下方即可立即恢复。
            </p>
            {this.state.message && (
              <p className="text-[12px] text-[#777773]/80 dark:text-[#8E8C87] truncate">
                {this.state.message}
              </p>
            )}
            <button
              type="button"
              onClick={this.handleRecover}
              className="notion-press mt-2 h-10 px-4 rounded-full bg-[#272725] dark:bg-[#EBEBEB] text-white dark:text-[#191919] text-[14px] font-medium inline-flex items-center gap-1.5"
            >
              <RefreshCw className="w-4 h-4" />
              <span>恢复视图</span>
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
