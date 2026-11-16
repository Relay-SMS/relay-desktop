import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { initDiagnostics } from "./lib/diag";
import "./theme.css";

// TEMP-DIAG (temporary diagnostics, remove before release): local-only
// log file + heartbeat, so a freeze leaves something to read.
initDiagnostics();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
