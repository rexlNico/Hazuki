import { useEffect, useMemo, useState } from "react";
import {
  formatDuration,
  formatTime,
  getStatus,
  listGames,
  onGameEvent,
  onGameSaved,
  onStatus,
  queueName,
  recordingsRoot,
  testRecording,
  type GameEvent,
  type GameSummary,
  type Status,
} from "../api";

const MAX_FEED = 50;

type ResultFilter = "all" | "Win" | "Lose";
type DateFilter = "all" | "today" | "week" | "month";

const DATE_RANGES: Record<Exclude<DateFilter, "all">, number> = {
  today: 1,
  week: 7,
  month: 30,
};

function describeEvent(e: GameEvent): string {
  switch (e.EventName) {
    case "ChampionKill":
      return `${e.KillerName} killed ${e.VictimName}`;
    case "Multikill":
      return `${e.KillerName} multikill ×${e.KillStreak}`;
    case "DragonKill":
      return `${e.KillerName} slew ${e.DragonType ?? ""} dragon`;
    case "BaronKill":
      return `${e.KillerName} slew Baron`;
    case "HeraldKill":
      return `${e.KillerName} slew Herald`;
    case "TurretKilled":
      return `${e.KillerName} destroyed a turret`;
    case "InhibKilled":
      return `${e.KillerName} destroyed an inhibitor`;
    case "GameEnd":
      return `Game ended: ${e.Result}`;
    default:
      return e.EventName;
  }
}

function startOfDay(daysAgo: number) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (daysAgo - 1));
  return d.getTime();
}

export default function Library({ onOpen }: { onOpen: (id: string) => void }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [feed, setFeed] = useState<GameEvent[]>([]);
  const [games, setGames] = useState<GameSummary[]>([]);
  const [root, setRoot] = useState("");
  const [testState, setTestState] = useState<string | null>(null);

  const [champion, setChampion] = useState("all");
  const [queue, setQueue] = useState("all");
  const [result, setResult] = useState<ResultFilter>("all");
  const [date, setDate] = useState<DateFilter>("all");

  useEffect(() => {
    getStatus().then(setStatus);
    listGames().then(setGames);
    recordingsRoot().then(setRoot);

    const unlisten = [
      onStatus(setStatus),
      onGameEvent((e) => setFeed((f) => [e, ...f].slice(0, MAX_FEED))),
      onGameSaved(() => {
        setFeed([]);
        listGames().then(setGames);
      }),
    ];
    return () => unlisten.forEach((p) => p.then((fn) => fn()));
  }, []);

  const runTest = async () => {
    setTestState("Recording 5 seconds…");
    try {
      setTestState(`Saved: ${await testRecording()}`);
    } catch (e) {
      setTestState(`Failed: ${e}`);
    }
  };

  const champions = useMemo(
    () => [...new Set(games.map((g) => g.champion).filter(Boolean) as string[])].sort(),
    [games],
  );
  const queues = useMemo(
    () => [...new Set(games.map((g) => g.queueId).filter((q) => q != null) as number[])],
    [games],
  );

  const filtered = games.filter(
    (g) =>
      (champion === "all" || g.champion === champion) &&
      (queue === "all" || String(g.queueId) === queue) &&
      (result === "all" || g.result === result) &&
      (date === "all" || Date.parse(g.startedAt) >= startOfDay(DATE_RANGES[date])),
  );

  const inGame = status?.gameId != null;

  return (
    <main className="app">
      <header className="app-header">
        <h1>Hazuki</h1>
        <div className="pills">
          <span className={`pill ${status?.clientConnected ? "ok" : "off"}`}>
            {status?.clientConnected ? "Client connected" : "Client not found"}
          </span>
          {status?.phase && <span className="pill">{status.phase}</span>}
          {status?.recording && <span className="pill rec">● REC</span>}
          <button className="btn" onClick={runTest} disabled={status?.recording}>
            Test recording
          </button>
        </div>
      </header>

      {testState && <p className="muted small">{testState}</p>}

      {inGame && (
        <section className="card">
          <h2>Current game</h2>
          <p>
            {status?.champion ?? "Loading…"} · {queueName(status?.queueId ?? null)} ·{" "}
            {status?.eventCount} events
          </p>
          {feed.length > 0 && (
            <ul className="feed">
              {feed.map((e) => (
                <li key={e.EventID}>
                  <span className="time">{formatTime(e.EventTime)}</span>
                  {describeEvent(e)}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <section className="card">
        <div className="card-head">
          <h2>Recorded games</h2>
          <span className="muted small" title={root}>
            {filtered.length} of {games.length}
          </span>
        </div>

        <div className="filters">
          <select value={champion} onChange={(e) => setChampion(e.target.value)}>
            <option value="all">All champions</option>
            {champions.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
          <select value={queue} onChange={(e) => setQueue(e.target.value)}>
            <option value="all">All queues</option>
            {queues.map((q) => (
              <option key={q} value={q}>
                {queueName(q)}
              </option>
            ))}
          </select>
          <select value={result} onChange={(e) => setResult(e.target.value as ResultFilter)}>
            <option value="all">Wins & losses</option>
            <option value="Win">Wins</option>
            <option value="Lose">Losses</option>
          </select>
          <select value={date} onChange={(e) => setDate(e.target.value as DateFilter)}>
            <option value="all">Any time</option>
            <option value="today">Today</option>
            <option value="week">Last 7 days</option>
            <option value="month">Last 30 days</option>
          </select>
        </div>

        {filtered.length === 0 ? (
          <p className="muted empty">
            {games.length === 0 ? "No games yet — start a game and it will appear here." : "No games match these filters."}
          </p>
        ) : (
          <ul className="game-list">
            {filtered.map((g) => (
              <li key={g.id}>
                <button className="game-row" onClick={() => onOpen(g.id)}>
                  <span className={`result-bar ${g.result === "Win" ? "win" : g.result === "Lose" ? "loss" : ""}`} />
                  <span className="game-main">
                    <strong>{g.champion ?? "Unknown"}</strong>
                    <span className="muted">
                      {queueName(g.queueId)} · {new Date(g.startedAt).toLocaleString()}
                    </span>
                  </span>
                  <span className="kda">
                    {g.kills ?? "–"} / <span className="deaths">{g.deaths ?? "–"}</span> / {g.assists ?? "–"}
                  </span>
                  <span className="muted num">{formatDuration(g.startedAt, g.endedAt)}</span>
                  <span className="muted num">
                    {g.highlightCount} highlight{g.highlightCount === 1 ? "" : "s"}
                  </span>
                  {!g.hasVideo && <span className="pill">no video</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
