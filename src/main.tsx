import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { initDiagnostics } from "./lib/diag";
import "./theme.css";

// Error log (local-only, permanent): log file + heartbeat, so a
// crash or freeze leaves something to read.
initDiagnostics();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
