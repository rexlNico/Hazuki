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

/** Sidebar entries; Transfers only shows with cloud backup on or transfers running. */
const NAV = [
  ["library", "Library"],
  ["clips", "Clips"],
  ["stats", "Stats"],
  ["transfers", "Transfers"],
  ["settings", "Settings"],
] as const;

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
      <aside className="sidebar">
        <div className="brand">
          <i aria-hidden="true" />
          Hazuki
        </div>
        <nav className="side-nav" aria-label="Main">
          {NAV.filter(([name]) => name !== "transfers" || cloudEnabled || transferCount > 0).map(([name, label]) => {
            const on = page.name === name || (name === "library" && page.name === "game");
            return (
              <button key={name} className={`side-link ${on ? "on" : ""}`} aria-current={on ? "page" : undefined} onClick={() => setPage({ name } as Page)}>
                {label}
                {name === "transfers" && transferCount > 0 && <span className="side-count">{transferCount}</span>}
              </button>
            );
          })}
        </nav>

        {(active.length > 0 || activeDown.length > 0) && (
          <div className="side-transfers">
            {active.length > 0 && (
              <button className="side-transfer" title="Show the transfers" onClick={() => setPage({ name: "transfers" })}>
                ↑ {active.length} upload{active.length === 1 ? "" : "s"}
                <span className="muted">
                  {current ? `${percent(current)}%` : active.every((u) => u.state === "paused") ? "paused" : ""}
                </span>
              </button>
            )}
            {activeDown.length > 0 && (
              <button className="side-transfer" title="Show the transfers" onClick={() => setPage({ name: "transfers" })}>
                ↓ {activeDown.length} download{activeDown.length === 1 ? "" : "s"}
                <span className="muted">
                  {currentDown ? `${percent(currentDown)}%` : activeDown.every((d) => d.state === "paused") ? "paused" : ""}
                </span>
              </button>
            )}
          </div>
        )}

        <div className={`side-status ${status?.recording ? "rec" : status?.clientConnected ? "ok" : "off"}`} role="status">
          <span className="dot" aria-hidden="true" />
          <span>
            {status?.recording
              ? `Recording${status.champion ? ` · ${status.champion}` : ""}`
              : status?.clientConnected
                ? status.phase && status.phase !== "None"
                  ? `Client connected · ${status.phase}`
                  : "Client connected · waiting for a game"
                : "League client not found"}
          </span>
        </div>
      </aside>

      <div className="content">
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
    </div>
  );
}
