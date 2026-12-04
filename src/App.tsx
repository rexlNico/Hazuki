import { useEffect, useState } from "react";
import Library from "./components/Library";
import GameView from "./components/GameView";
import SettingsPage from "./components/SettingsPage";
import { UpdateBanner } from "./components/Updates";
import { getStatus, onStatus, testRecording, type Status } from "./api";
import "./App.css";

type Page = { name: "library" } | { name: "game"; id: string } | { name: "settings" };

export default function App() {
  const [page, setPage] = useState<Page>({ name: "library" });
  const [status, setStatus] = useState<Status | null>(null);
  const [testState, setTestState] = useState<string | null>(null);

  useEffect(() => {
    getStatus().then(setStatus);
    const unlisten = onStatus(setStatus);
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  const runTest = async () => {
    setTestState("Recording 5 seconds…");
    try {
      setTestState(`Test recording saved: ${await testRecording()}`);
    } catch (e) {
      setTestState(`Test recording failed: ${e}`);
    }
  };

  return (
    <div className="shell">
      <nav className="topbar">
        <span className="brand">Hazuki</span>
        <button
          className={`tab ${page.name !== "settings" ? "active" : ""}`}
          onClick={() => setPage({ name: "library" })}
        >
          Library
        </button>
        <button
          className={`tab ${page.name === "settings" ? "active" : ""}`}
          onClick={() => setPage({ name: "settings" })}
        >
          Settings
        </button>
        <div className="pills">
          <span className={`pill ${status?.clientConnected ? "ok" : "off"}`}>
            {status?.clientConnected ? "Client connected" : "Client not found"}
          </span>
          {status?.phase && status.phase !== "None" && <span className="pill">{status.phase}</span>}
          {status?.recording && <span className="pill rec">● REC</span>}
          <button className="btn" onClick={runTest} disabled={status?.recording}>
            Test recording
          </button>
        </div>
      </nav>

      <UpdateBanner recording={!!status?.recording} />

      {testState && (
        <p className="muted small banner" onClick={() => setTestState(null)} title="Dismiss">
          {testState}
        </p>
      )}

      {page.name === "library" && (
        <Library status={status} onOpen={(id) => setPage({ name: "game", id })} />
      )}
      {page.name === "game" && (
        <GameView id={page.id} onBack={() => setPage({ name: "library" })} />
      )}
      {page.name === "settings" && <SettingsPage recording={!!status?.recording} />}
    </div>
  );
}
