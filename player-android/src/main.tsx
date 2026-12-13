import { Component, ErrorInfo, ReactNode, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/app.css";
import { applyCachedBootTheme } from "./themes/themes";
import { applyNativeSafeAreaInsets } from "./utils/platform";
import App from "./App";

class AppErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    if (import.meta.env.DEV) {
      console.error("Cadence UI crash:", error, info);
    }
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          background: "var(--bg)",
          color: "var(--ink)",
        }}
      >
        <div className="glass-panel glass-panel--solid" style={{ maxWidth: 460, padding: 26, textAlign: "center" }}>
          <div style={{ fontSize: 19, fontWeight: 800, marginBottom: 8 }}>
            Cadence hit an unexpected error
          </div>
          <div style={{ fontSize: 13, color: "var(--ink-muted)", marginBottom: 18, wordBreak: "break-word" }}>
            {import.meta.env.DEV
              ? this.state.error.message || "Unexpected rendering failure"
              : "An unexpected error occurred. Reload Cadence to continue."}
          </div>
          <div style={{ display: "flex", justifyContent: "center", gap: 10 }}>
            <button
              type="button"
              className="pill-btn pill-btn--accent"
              onClick={() => window.location.reload()}
            >
              Reload Cadence
            </button>
          </div>
        </div>
      </div>
    );
  }
}

// Apply cached theme & Liquid Glass CSS variables synchronously before first React paint
applyCachedBootTheme();
applyNativeSafeAreaInsets();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </StrictMode>,
);
