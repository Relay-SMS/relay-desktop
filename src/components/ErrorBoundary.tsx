import { Component, type ErrorInfo, type ReactNode } from "react";
import { diag } from "../lib/diag";

/**
 * Catches render errors anywhere in the app and shows the error instead
 * of a white screen, with a Reload button. A white screen with no
 * message cannot be diagnosed; this one names the failure, so the next
 * report of a crash comes with the actual error attached.
 */
export class ErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("Relay Desktop crashed:", error, info);
    // TEMP-DIAG (temporary diagnostics, remove before release).
    diag("error", `render crash: ${error.message}`);
  }

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="crash-screen">
          <p className="crash-title">Something went wrong</p>
          <p className="crash-message">{this.state.error.message}</p>
          {this.state.error.stack && (
            <pre className="crash-stack">{this.state.error.stack}</pre>
          )}
          <button
            type="button"
            className="crash-reload"
            onClick={() => window.location.reload()}
          >
            Reload
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
