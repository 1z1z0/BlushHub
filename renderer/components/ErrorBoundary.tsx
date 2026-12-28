import { Component, type ErrorInfo, type ReactNode } from "react";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    hasError: false,
    message: "",
  };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    const message =
      error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : "界面渲染遇到意外异常。";
    return { hasError: true, message };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    // Keep diagnostic trace in console without crashing the host window silently.
    console.error("BlushHub renderer ErrorBoundary caught:", error, info.componentStack);
  }

  private handleRetry = () => {
    this.setState({ hasError: false, message: "" });
  };

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div
        role="alert"
        style={{
          minHeight: "100vh",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: "12px",
          padding: "24px",
          background: "#111113",
          color: "#f4f4f5",
          fontFamily: "system-ui, -apple-system, sans-serif",
          textAlign: "center",
        }}
      >
        <strong style={{ fontSize: "16px" }}>BlushHub 界面发生意外异常</strong>
        <p style={{ margin: 0, maxWidth: "460px", fontSize: "13px", opacity: 0.8, lineHeight: 1.5 }}>
          {this.state.message || "渲染层遇到未预期的数据格式，已自动拦截以避免白屏。"}
        </p>
        <div style={{ display: "flex", gap: "10px", marginTop: "6px" }}>
          <button
            type="button"
            onClick={this.handleRetry}
            style={{
              padding: "8px 16px",
              borderRadius: "8px",
              border: "1px solid rgba(255,255,255,0.2)",
              background: "#27272a",
              color: "#ffffff",
              cursor: "pointer",
            }}
          >
            重试渲染
          </button>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              padding: "8px 16px",
              borderRadius: "8px",
              border: "none",
              background: "#f43f5e",
              color: "#ffffff",
              cursor: "pointer",
            }}
          >
            重新加载界面
          </button>
        </div>
      </div>
    );
  }
}
