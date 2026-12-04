import { useEffect, useState } from "react";
import Library from "./components/Library";
import GameView from "./components/GameView";
import SettingsPage from "./components/SettingsPage";
import { UpdateBanner } from "./components/Updates";
import { isActive, percent, useUploads } from "./uploads";
import { getStatus, onStatus, type Status } from "./api";
import "./App.css";

type Page = { name: "library" } | { name: "game"; id: string } | { name: "settings" };

export default function App() {
  const [page, setPage] = useState<Page>({ name: "library" });
  const [status, setStatus] = useState<Status | null>(null);
  const uploads = useUploads();
  const active = [...uploads.values()].filter(isActive);
  const current = active.find((u) => u.state === "uploading");

  useEffect(() => {
    getStatus().then(setStatus);
    const unlisten = onStatus(setStatus);
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);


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
          {active.length > 0 && (
            <span className="pill" title={active.map((u) => `${u.game}/${u.path}: ${u.state}`).join(", ")}>
              ↑ {active.length} upload{active.length === 1 ? "" : "s"}
              {current ? ` · ${percent(current)}%` : active.every((u) => u.state === "paused") ? " · paused" : ""}
            </span>
          )}
        </div>
      </nav>

      <UpdateBanner recording={!!status?.recording} />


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
