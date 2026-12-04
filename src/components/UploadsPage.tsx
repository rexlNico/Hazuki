import { useEffect, useMemo, useRef, useState } from "react";
import { Clapperboard, FileJson, Film, Gauge, Pause, Play, RotateCcw, Square, Trash2 } from "lucide-react";
import {
  clearFinishedUploads,
  formatBytes,
  getSettings,
  listGames,
  queueName,
  saveSettings,
  setUploadsPaused,
  uploadRetry,
  uploadStop,
  type GameSummary,
  type UploadStatus,
} from "../api";
import { percent, useQueue } from "../uploads";
import { ChampionIcon } from "./Icons";

const LIMITS = [0, 2, 5, 10, 20, 50, 100];

const STATE_LABEL: Record<UploadStatus["state"], string> = {
  queued: "Waiting",
  uploading: "Uploading",
  paused: "Paused",
  done: "Done",
  failed: "Failed",
  stopped: "Stopped",
};

function fileLabel(path: string) {
  if (path === "game.json") return "Game data";
  if (path.startsWith("clips/")) return path.slice(6);
  return "Full recording";
}

function FileIcon({ path }: { path: string }) {
  if (path === "game.json") return <FileJson size={16} />;
  if (path.startsWith("clips/")) return <Clapperboard size={16} />;
  return <Film size={16} />;
}

/** Upload speed per item from successive progress samples (bytes/s). */
function useSpeeds(items: UploadStatus[]) {
  const samples = useRef(new Map<string, { sent: number; at: number; speed: number }>());
  return useMemo(() => {
    const now = performance.now();
    const speeds = new Map<string, number>();
    for (const item of items) {
      const k = `${item.game}|${item.path}`;
      if (item.state !== "uploading") {
        samples.current.delete(k);
        continue;
      }
      const prev = samples.current.get(k);
      let speed = prev?.speed ?? 0;
      if (prev && item.sent > prev.sent && now > prev.at) {
        const instant = ((item.sent - prev.sent) / (now - prev.at)) * 1000;
        speed = prev.speed ? prev.speed * 0.7 + instant * 0.3 : instant; // smoothed
      }
      samples.current.set(k, { sent: item.sent, at: now, speed });
      speeds.set(k, speed);
    }
    return speeds;
  }, [items]);
}

export default function UploadsPage({ onOpenGame }: { onOpenGame: (id: string) => void }) {
  const [view, refresh] = useQueue();
  const [games, setGames] = useState<Map<string, GameSummary>>(new Map());
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    listGames().then((list) => setGames(new Map(list.map((g) => [g.id, g]))));
  }, []);

  const items = view?.items ?? [];
  const speeds = useSpeeds(items);
  const pending = items.filter((i) => ["queued", "uploading", "paused"].includes(i.state));
  const history = items.filter((i) => !["queued", "uploading", "paused"].includes(i.state));

  const act = (fn: () => Promise<unknown>) => {
    setError(null);
    fn()
      .then(refresh)
      .catch((e) => setError(String(e)));
  };

  const setLimit = (mbps: number) =>
    act(async () => {
      const s = await getSettings();
      await saveSettings({ ...s, cloud: { ...s.cloud, maxUploadMbps: mbps } });
    });

  const remainingBytes = pending.reduce((sum, i) => sum + Math.max(0, i.total - i.sent), 0);

  return (
    <main className="app uploads-page">
      <div className="settings-head">
        <h1>Uploads</h1>
        <div className="player-controls">
          <label className="inline limit" title="Upload speed limit">
            <Gauge size={15} />
            <select value={view?.limitMbps ? Math.round(view.limitMbps) : 0} onChange={(e) => setLimit(Number(e.target.value))}>
              {LIMITS.map((l) => (
                <option key={l} value={l}>
                  {l === 0 ? "No limit" : `${l} Mbit/s`}
                </option>
              ))}
              {view && view.limitMbps > 0 && !LIMITS.includes(Math.round(view.limitMbps)) && (
                <option value={Math.round(view.limitMbps)}>{Math.round(view.limitMbps)} Mbit/s</option>
              )}
            </select>
          </label>
          {view?.paused ? (
            <button className="btn" onClick={() => act(() => setUploadsPaused(false))}>
              <Play size={14} /> Resume all
            </button>
          ) : (
            <button className="btn ghost" onClick={() => act(() => setUploadsPaused(true))} disabled={pending.length === 0}>
              <Pause size={14} /> Pause all
            </button>
          )}
        </div>
      </div>
      {error && <p className="error small">{error}</p>}

      <section className="card">
        <div className="card-head">
          <h2>Queue</h2>
          <span className="muted small">
            {pending.length === 0
              ? "Nothing to upload"
              : `${pending.length} item${pending.length === 1 ? "" : "s"}${remainingBytes ? ` · ${formatBytes(remainingBytes)} left` : ""}`}
            {view?.paused && " · paused"}
          </span>
        </div>
        {pending.length === 0 ? (
          <p className="muted empty">Uploads you start, or automatic uploads after games, show up here.</p>
        ) : (
          <ul className="queue">
            {pending.map((item) => (
              <QueueRow
                key={`${item.game}|${item.path}`}
                item={item}
                game={games.get(item.game)}
                speed={speeds.get(`${item.game}|${item.path}`) ?? 0}
                onOpenGame={onOpenGame}
                onStop={() => act(() => uploadStop(item.game, item.path))}
              />
            ))}
          </ul>
        )}
      </section>

      {history.length > 0 && (
        <section className="card">
          <div className="card-head">
            <h2>Recent</h2>
            <button className="btn ghost" onClick={() => act(clearFinishedUploads)}>
              <Trash2 size={14} /> Clear
            </button>
          </div>
          <ul className="queue">
            {history.map((item) => (
              <QueueRow
                key={`${item.game}|${item.path}`}
                item={item}
                game={games.get(item.game)}
                speed={0}
                onOpenGame={onOpenGame}
                onRetry={() => act(() => uploadRetry(item.game, item.path))}
              />
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}

function QueueRow(props: {
  item: UploadStatus;
  game: GameSummary | undefined;
  speed: number;
  onOpenGame: (id: string) => void;
  onStop?: () => void;
  onRetry?: () => void;
}) {
  const { item, game, speed, onOpenGame, onStop, onRetry } = props;
  const pct = percent(item);
  const eta = speed > 0 && item.total > item.sent ? (item.total - item.sent) / speed : null;

  let detail: string;
  if (item.state === "paused") detail = item.hold === "game" ? "Paused while you're in a game" : "Paused";
  else if (item.state === "uploading" && item.total)
    detail = `${formatBytes(item.sent)} of ${formatBytes(item.total)}${speed ? ` · ${formatBytes(speed)}/s` : ""}${
      eta != null ? ` · ${formatEta(eta)} left` : ""
    }`;
  else if (item.error) detail = item.error;
  else if (item.state === "done" && item.total) detail = formatBytes(item.total);
  else detail = STATE_LABEL[item.state];

  return (
    <li className={`queue-row ${item.state}`}>
      <span className="queue-icon">
        <FileIcon path={item.path} />
      </span>
      <button className="queue-main" onClick={() => onOpenGame(item.game)} title="Open game">
        <span className="queue-title">
          {game && <ChampionIcon name={game.champion} size={18} />}
          <strong>{fileLabel(item.path)}</strong>
          <span className="muted">
            {game ? `${game.champion ?? "Unknown"} · ${queueName(game.queueId)} · ${new Date(game.startedAt).toLocaleDateString()}` : item.game}
          </span>
        </span>
        {(item.state === "uploading" || item.state === "paused") && (
          <span className="progress">
            <span style={{ width: `${pct}%` }} />
          </span>
        )}
        <span className={`small ${item.state === "failed" ? "error" : "muted"}`}>{detail}</span>
      </button>
      <span className="queue-state small">{item.state === "uploading" ? `${pct}%` : STATE_LABEL[item.state]}</span>
      {onStop && (
        <button className="icon-btn danger" title="Stop this upload" onClick={onStop}>
          <Square size={14} />
        </button>
      )}
      {onRetry && (item.state === "failed" || item.state === "stopped") && (
        <button className="icon-btn" title="Start again" onClick={onRetry}>
          <RotateCcw size={14} />
        </button>
      )}
    </li>
  );
}

function formatEta(seconds: number) {
  if (seconds < 60) return `${Math.ceil(seconds)} s`;
  if (seconds < 3600) return `${Math.ceil(seconds / 60)} min`;
  return `${Math.floor(seconds / 3600)} h ${Math.ceil((seconds % 3600) / 60)} min`;
}
