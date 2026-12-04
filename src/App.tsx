import { useEffect, useState } from "react";
import {
  formatGameTime,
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
} from "./api";
import "./App.css";

const MAX_FEED = 50;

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

export default function App() {
  const [status, setStatus] = useState<Status | null>(null);
  const [feed, setFeed] = useState<GameEvent[]>([]);
  const [games, setGames] = useState<GameSummary[]>([]);
  const [root, setRoot] = useState("");
  const [testState, setTestState] = useState<string | null>(null);

  const runTest = async () => {
    setTestState("Recording 5 seconds…");
    try {
      setTestState(`Saved: ${await testRecording()}`);
    } catch (e) {
      setTestState(`Failed: ${e}`);
    }
  };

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

      <section className="card">
        <h2>Current game</h2>
        {inGame ? (
          <p>
            {status?.champion ?? "Loading…"} · {queueName(status?.queueId ?? null)} ·{" "}
            {status?.eventCount} events
          </p>
        ) : (
          <p className="muted">Waiting for a game to start…</p>
        )}
        {feed.length > 0 && (
          <ul className="feed">
            {feed.map((e) => (
              <li key={e.EventID}>
                <span className="time">{formatGameTime(e.EventTime)}</span>
                {describeEvent(e)}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card">
        <h2>Recorded games</h2>
        <p className="muted small">{root}</p>
        {games.length === 0 ? (
          <p className="muted">No games yet.</p>
        ) : (
          <table className="games">
            <thead>
              <tr>
                <th>Date</th>
                <th>Champion</th>
                <th>Queue</th>
                <th>Result</th>
                <th>Events</th>
              </tr>
            </thead>
            <tbody>
              {games.map((g) => (
                <tr key={g.id}>
                  <td>{new Date(g.startedAt).toLocaleString()}</td>
                  <td>{g.champion ?? "—"}</td>
                  <td>{queueName(g.queueId)}</td>
                  <td className={g.result === "Win" ? "win" : g.result === "Lose" ? "loss" : ""}>
                    {g.result ?? "—"}
                  </td>
                  <td>{g.eventCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}
