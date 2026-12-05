import { useEffect, useState } from "react";
import Library from "./components/Library";
import GameView from "./components/GameView";
import SettingsPage from "./components/SettingsPage";
import TransfersPage from "./components/TransfersPage";
import StatsPage from "./components/StatsPage";
import ClipsPage from "./components/ClipsPage";
import { UpdateBanner } from "./components/Updates";
import { isActive, percent, useCloudEnabled, useDownloads, useUploads } from "./uploads";
import { getStatus, onStatus, type Status } from "./api";
import "./App.css";

type Page = { name: "library" } | { name: "game"; id: string } | { name: "settings" } | { name: "transfers" } | { name: "stats" } | { name: "clips" };

export default function App() {
  const [page, setPage] = useState<Page>({ name: "library" });
  const [status, setStatus] = useState<Status | null>(null);
  const uploads = useUploads();
  const downloads = useDownloads();
  const cloudEnabled = useCloudEnabled(page.name);
  const active = [...uploads.values()].filter(isActive);
  const current = active.find((u) => u.state === "uploading");
  const activeDown = [...downloads.values()].filter(isActive);
  const currentDown = activeDown.find((d) => d.state === "uploading");
  const transferCount = active.length + activeDown.length;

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
          className={`tab ${page.name === "library" || page.name === "game" ? "active" : ""}`}
          onClick={() => setPage({ name: "library" })}
        >
          Library
        </button>
        <button className={`tab ${page.name === "clips" ? "active" : ""}`} onClick={() => setPage({ name: "clips" })}>
          Clips
        </button>
        <button className={`tab ${page.name === "stats" ? "active" : ""}`} onClick={() => setPage({ name: "stats" })}>
          Stats
        </button>
        {(cloudEnabled || transferCount > 0) && (
          <button
            className={`tab ${page.name === "transfers" ? "active" : ""}`}
            onClick={() => setPage({ name: "transfers" })}
          >
            Transfers{transferCount > 0 ? ` (${transferCount})` : ""}
          </button>
        )}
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
            <button className="pill pill-btn" title="Show the transfers" onClick={() => setPage({ name: "transfers" })}>
              ↑ {active.length} upload{active.length === 1 ? "" : "s"}
              {current ? ` · ${percent(current)}%` : active.every((u) => u.state === "paused") ? " · paused" : ""}
            </button>
          )}
          {activeDown.length > 0 && (
            <button className="pill pill-btn" title="Show the transfers" onClick={() => setPage({ name: "transfers" })}>
              ↓ {activeDown.length} download{activeDown.length === 1 ? "" : "s"}
              {currentDown
                ? ` · ${percent(currentDown)}%`
                : activeDown.every((d) => d.state === "paused")
                  ? " · paused"
                  : ""}
            </button>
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
      {page.name === "stats" && <StatsPage onOpenGame={(id) => setPage({ name: "game", id })} />}
      {page.name === "clips" && <ClipsPage onOpenGame={(id) => setPage({ name: "game", id })} />}
      {page.name === "transfers" && <TransfersPage onOpenGame={(id) => setPage({ name: "game", id })} />}
    </div>
  );
}
