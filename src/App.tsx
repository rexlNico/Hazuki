import { useCallback, useEffect, useMemo, useState } from "react";
import Library, { type LibraryFilter } from "./components/Library";
import GameView from "./components/GameView";
import SettingsPage from "./components/SettingsPage";
import TransfersPage from "./components/TransfersPage";
import StatsPage from "./components/StatsPage";
import ClipsPage from "./components/ClipsPage";
import { UpdateBanner } from "./components/Updates";
import { isActive, percent, useCloudEnabled, useDownloads, useUploads } from "./uploads";
import { ChampionIcon } from "./components/Icons";
import {
  getStatus,
  getViewDefaults,
  listGames,
  onClipsReady,
  onGameSaved,
  onStatus,
  onStorageChanged,
  queueName,
  type GameSummary,
  type Status,
} from "./api";
import "./App.css";

/** Sidebar entries; Transfers only shows with cloud backup on or transfers running. */
const NAV = [
  ["library", "Library"],
  ["clips", "Clips"],
  ["stats", "Stats"],
  ["transfers", "Transfers"],
  ["settings", "Settings"],
] as const;

/** How many champions and queues the sidebar offers as quick filters. */
const SIDE_CHAMPIONS = 5;
const SIDE_QUEUES = 3;

/** The most common values first, with how often they occur. */
function mostCommon<T>(list: T[], limit: number): [T, number][] {
  const counts = new Map<T, number>();
  for (const v of list) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, limit);
}

type Page = { name: "library" } | { name: "game"; id: string } | { name: "settings" } | { name: "transfers" } | { name: "stats" } | { name: "clips" };

export default function App() {
  const [page, setPage] = useState<Page>({ name: "library" });
  const [status, setStatus] = useState<Status | null>(null);
  const [games, setGames] = useState<GameSummary[]>([]);
  const [filter, setFilter] = useState<LibraryFilter>({ champion: "all", queue: "all" });
  const uploads = useUploads();
  const downloads = useDownloads();
  const cloudEnabled = useCloudEnabled(page.name);
  const active = [...uploads.values()].filter(isActive);
  const current = active.find((u) => u.state === "uploading");
  const activeDown = [...downloads.values()].filter(isActive);
  const currentDown = activeDown.find((d) => d.state === "uploading");
  const transferCount = active.length + activeDown.length;

  const refreshGames = useCallback(() => {
    listGames().then(setGames);
  }, []);

  useEffect(() => {
    refreshGames();
    getViewDefaults().then(({ library: d }) => d?.queue && setFilter((f) => ({ ...f, queue: d.queue! })));
    const unlisten = [onStorageChanged(refreshGames), onClipsReady(refreshGames), onGameSaved(refreshGames)];
    return () => unlisten.forEach((p) => p.then((fn) => fn()));
  }, [refreshGames]);

  // A game page can favourite or delete games; show that when coming back.
  useEffect(() => {
    if (page.name === "library") refreshGames();
  }, [page.name, refreshGames]);

  const sideChampions = useMemo(() => mostCommon(games.map((g) => g.champion).filter(Boolean) as string[], SIDE_CHAMPIONS), [games]);
  const sideQueues = useMemo(() => mostCommon(games.map((g) => g.queueId).filter((q) => q != null) as number[], SIDE_QUEUES), [games]);
  const quickFilter = (next: Partial<LibraryFilter>) => {
    setFilter((f) => ({ ...f, ...next }));
    setPage({ name: "library" });
  };
  const onLibrary = page.name === "library";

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
                {name === "library" && games.length > 0 && <span className="side-count quiet">{games.length}</span>}
              </button>
            );
          })}
        </nav>

        {sideChampions.length > 0 && (
          <nav className="side-nav" aria-label="Champions">
            <div className="side-sec">Champions</div>
            {sideChampions.map(([c, n]) => {
              const on = onLibrary && filter.champion === c;
              return (
                <button
                  key={c}
                  className={`side-link ${on ? "on" : ""}`}
                  aria-pressed={on}
                  title={on ? "Show all champions" : `Show only ${c} games`}
                  onClick={() => quickFilter({ champion: on ? "all" : c })}
                >
                  <ChampionIcon name={c} size={20} />
                  <span className="side-label">{c}</span>
                  <span className="side-count quiet">{n}</span>
                </button>
              );
            })}
          </nav>
        )}

        {sideQueues.length > 1 && (
          <nav className="side-nav" aria-label="Queues">
            <div className="side-sec">Queue</div>
            {sideQueues.map(([q, n]) => {
              const on = onLibrary && filter.queue === String(q);
              return (
                <button
                  key={q}
                  className={`side-link ${on ? "on" : ""}`}
                  aria-pressed={on}
                  title={on ? "Show all queues" : `Show only ${queueName(q)} games`}
                  onClick={() => quickFilter({ queue: on ? "all" : String(q) })}
                >
                  <span className="side-label">{queueName(q)}</span>
                  <span className="side-count quiet">{n}</span>
                </button>
              );
            })}
          </nav>
        )}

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
        <Library
          status={status}
          games={games}
          setGames={setGames}
          filter={filter}
          setFilter={setFilter}
          onOpen={(id) => setPage({ name: "game", id })}
        />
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
