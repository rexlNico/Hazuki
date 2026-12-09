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
import "./command.css";

/** Sidebar entries; Transfers only shows with cloud backup on or transfers running. */
const NAV = [
  ["library", "Library", ""],
  ["clips", "Clips", "G C"],
  ["stats", "Stats", "G S"],
  ["transfers", "Transfers", "G T"],
  ["settings", "Settings", ","],
] as const;

/** How many champions and queues the sidebar offers as quick filters. */
const SIDE_CHAMPIONS = 4;
const SIDE_QUEUES = 2;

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


  // Preview keys: G then L / C / S / T opens a page, "," the settings,
  // Ctrl+K the library search.
  useEffect(() => {
    let chord = 0;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPage({ name: "library" });
        requestAnimationFrame(() => document.getElementById("lib-search")?.focus());
        return;
      }
      const t = e.target as HTMLElement | null;
      if (e.ctrlKey || e.altKey || e.metaKey || t?.closest("input, textarea, select, [contenteditable]")) return;
      const key = e.key.toLowerCase();
      if (Date.now() - chord < 1200) {
        chord = 0;
        const to = ({ l: "library", c: "clips", s: "stats", t: "transfers" } as const)[key as "l"];
        if (to) setPage({ name: to });
        return;
      }
      if (key === "g") chord = Date.now();
      else if (e.key === ",") setPage({ name: "settings" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const statusText = status?.recording
    ? `Recording${status.champion ? ` · ${status.champion}` : ""}`
    : status?.clientConnected
      ? status.phase && status.phase !== "None" && status.phase !== "Lobby"
        ? `Client connected · ${status.phase}`
        : "Client connected · waiting for a game"
      : "League client not found";

  return (
    <div className="shell">
      <aside className="side">
        <div className="brand">
          <i aria-hidden="true" />
          Hazuki
        </div>
        {NAV.filter(([name]) => name !== "transfers" || cloudEnabled || transferCount > 0).map(([name, label, kbd]) => {
          const on = page.name === name || (name === "library" && page.name === "game");
          return (
            <button
              key={name}
              className={`nav ${on ? "on" : ""}`}
              aria-current={on ? "page" : undefined}
              onClick={() => setPage({ name } as Page)}
            >
              {label}
              {name === "library" ? (
                <span className="count">{games.length}</span>
              ) : name === "transfers" && transferCount > 0 ? (
                <span className="count">{transferCount}</span>
              ) : (
                <kbd>{kbd}</kbd>
              )}
            </button>
          );
        })}

        {sideChampions.length > 0 && <div className="navsec">Champions</div>}
        {sideChampions.map(([c, n]) => {
          const on = onLibrary && filter.champion === c;
          return (
            <button
              key={c}
              className={`nav ${on ? "on" : ""}`}
              aria-pressed={on}
              title={on ? "Show all champions" : `Show only ${c} games`}
              onClick={() => quickFilter({ champion: on ? "all" : c })}
            >
              <ChampionIcon name={c} size={22} />
              {c}
              <span className="count">{n}</span>
            </button>
          );
        })}

        {sideQueues.length > 0 && <div className="navsec">Queue</div>}
        {sideQueues.map(([q]) => {
          const on = onLibrary && filter.queue === String(q);
          return (
            <button
              key={q}
              className={`nav ${on ? "on" : ""}`}
              aria-pressed={on}
              title={on ? "Show all queues" : `Show only ${queueName(q)} games`}
              onClick={() => quickFilter({ queue: on ? "all" : String(q) })}
            >
              {queueName(q)}
            </button>
          );
        })}

        {(active.length > 0 || activeDown.length > 0) && (
          <div className="side-transfers">
            {active.length > 0 && (
              <button className="nav" title="Show the transfers" onClick={() => setPage({ name: "transfers" })}>
                ↑ {active.length} upload{active.length === 1 ? "" : "s"}
                <span className="count">
                  {current ? `${percent(current)}%` : active.every((u) => u.state === "paused") ? "paused" : ""}
                </span>
              </button>
            )}
            {activeDown.length > 0 && (
              <button className="nav" title="Show the transfers" onClick={() => setPage({ name: "transfers" })}>
                ↓ {activeDown.length} download{activeDown.length === 1 ? "" : "s"}
                <span className="count">
                  {currentDown ? `${percent(currentDown)}%` : activeDown.every((d) => d.state === "paused") ? "paused" : ""}
                </span>
              </button>
            )}
          </div>
        )}

        <div className={`rec ${status?.recording ? "recording" : status?.clientConnected ? "" : "off"}`} role="status">
          <span className="dot" aria-hidden="true" />
          {statusText}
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
        {page.name === "game" && <GameView id={page.id} onBack={() => setPage({ name: "library" })} />}
        {page.name === "settings" && <SettingsPage recording={!!status?.recording} />}
        {page.name === "stats" && <StatsPage onOpenGame={(id) => setPage({ name: "game", id })} />}
        {page.name === "clips" && <ClipsPage onOpenGame={(id) => setPage({ name: "game", id })} />}
        {page.name === "transfers" && <TransfersPage onOpenGame={(id) => setPage({ name: "game", id })} />}
      </div>
    </div>
  );
}
