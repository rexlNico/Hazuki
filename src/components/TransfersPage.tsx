import { useEffect, useMemo, useRef, useState } from "react";
import { Clapperboard, Download, FileJson, Film, Gauge, Pause, Play, RotateCcw, Square, Trash2, Upload } from "lucide-react";
import {
  formatBytes,
  getSettings,
  listGames,
  queueName,
  saveSettings,
  transfers,
  type Direction,
  type GameSummary,
  type UploadStatus,
} from "../api";
import { percent, useQueue } from "../uploads";
import { ChampionIcon } from "./Icons";

const LIMITS = [0, 2, 5, 10, 20, 50, 100];

const STATE_LABEL: Record<UploadStatus["state"], string> = {
  queued: "Waiting",
  uploading: "Transferring",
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

/** Transfer speed per item from successive progress samples (bytes/s). */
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

export default function TransfersPage({ onOpenGame }: { onOpenGame: (id: string) => void }) {
  const [games, setGames] = useState<Map<string, GameSummary>>(new Map());

  useEffect(() => {
    listGames().then((list) => setGames(new Map(list.map((g) => [g.id, g]))));
  }, []);

  return (
    <main className="app uploads-page">
      <div className="settings-head">
        <h1>Transfers</h1>
      </div>
      <TransferSection direction="upload" games={games} onOpenGame={onOpenGame} />
      <TransferSection direction="download" games={games} onOpenGame={onOpenGame} />
    </main>
  );
}

const SECTION = {
  upload: {
    title: "Uploads",
    icon: <Upload size={16} />,
    empty: "Uploads you start, or automatic uploads after games, show up here.",
    idle: "Nothing to upload",
    limitKey: "maxUploadMbps",
  },
  download: {
    title: "Downloads",
    icon: <Download size={16} />,
    empty: "Files you get back from the cloud (cloud icon → Download to this PC) show up here.",
    idle: "Nothing to download",
    limitKey: "maxDownloadMbps",
  },
} as const;

/** One queue (uploads or downloads): speed limit, pause, running/queued items and recent history. */
function TransferSection(props: {
  direction: Direction;
  games: Map<string, GameSummary>;
  onOpenGame: (id: string) => void;
}) {
  const { direction, games, onOpenGame } = props;
  const meta = SECTION[direction];
  const api = transfers[direction];
  const [view, refresh] = useQueue(direction);
  const [error, setError] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);

  const items = view?.items ?? [];
  const speeds = useSpeeds(items);
  // Failed items that will be tried again on their own stay with the pending ones.
  const isPending = (i: UploadStatus) => ["queued", "uploading", "paused"].includes(i.state) || !!i.retryAt;
  const pending = items.filter(isPending);
  const history = items.filter((i) => !isPending(i));
  const failedCount = items.filter((i) => i.state === "failed").length;

  const act = (fn: () => Promise<unknown>) => {
    setError(null);
    fn()
      .then(refresh)
      .catch((e) => setError(String(e)));
  };

  const setLimit = (mbps: number) =>
    act(async () => {
      const s = await getSettings();
      await saveSettings({ ...s, cloud: { ...s.cloud, [meta.limitKey]: mbps } });
    });

  const remainingBytes = pending.reduce((sum, i) => sum + Math.max(0, i.total - i.sent), 0);
  const totalSpeed = [...speeds.values()].reduce((a, b) => a + b, 0);
  const limit = view?.limitMbps ? Math.round(view.limitMbps * 10) / 10 : 0;
  const [draft, setDraft] = useState<string | null>(null);
  const applyDraft = () => {
    if (draft == null) return;
    const mbps = Number(draft.replace(",", "."));
    setDraft(null);
    if (Number.isFinite(mbps) && mbps >= 0 && mbps !== limit) setLimit(Math.round(mbps * 10) / 10);
  };

  return (
    <section className="card transfer-section">
      <div className="card-head transfer-head">
        <h2 className="transfer-title">
          {meta.icon} {meta.title}
        </h2>
        <span className="muted small transfer-summary">
          {pending.length === 0
            ? meta.idle
            : `${pending.length} item${pending.length === 1 ? "" : "s"}${remainingBytes ? ` · ${formatBytes(remainingBytes)} left` : ""}${
                totalSpeed > 0 ? ` · ${formatBytes(totalSpeed)}/s` : ""
              }`}
          {view?.paused && " · paused"}
        </span>
        <div className="player-controls">
          <label className="inline limit" title={`${meta.title.slice(0, -1)} speed limit`}>
            <Gauge size={15} />
            {draft != null ? (
              <>
                <input
                  className="input num limit-input"
                  type="number"
                  min={0}
                  step={0.5}
                  autoFocus
                  placeholder="e.g. 15"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onBlur={applyDraft}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") applyDraft();
                    if (e.key === "Escape") setDraft(null);
                  }}
                />
                <span className="small">Mbit/s</span>
              </>
            ) : (
              <select
                value={limit}
                onChange={(e) =>
                  e.target.value === "custom" ? setDraft(limit ? String(limit) : "") : setLimit(Number(e.target.value))
                }
              >
                {LIMITS.map((l) => (
                  <option key={l} value={l}>
                    {l === 0 ? "No limit" : `${l} Mbit/s`}
                  </option>
                ))}
                {limit > 0 && !LIMITS.includes(limit) && <option value={limit}>{limit} Mbit/s</option>}
                <option value="custom">Custom…</option>
              </select>
            )}
          </label>
          {failedCount > 0 && (
            <button className="btn ghost small" onClick={() => act(api.retryFailed)} title="Try every failed transfer again now">
              <RotateCcw size={13} /> Retry all ({failedCount})
            </button>
          )}
          {view?.paused ? (
            <button className="btn small" onClick={() => act(() => api.setPaused(false))}>
              <Play size={13} /> Resume
            </button>
          ) : (
            <button className="btn ghost small" onClick={() => act(() => api.setPaused(true))} disabled={pending.length === 0}>
              <Pause size={13} /> Pause
            </button>
          )}
        </div>
      </div>
      {error && <p className="error small">{error}</p>}

      {pending.length === 0 ? (
        <p className="muted small transfer-empty">{meta.empty}</p>
      ) : (
        <ul className="queue">
          {pending.map((item) => (
            <QueueRow
              key={`${item.game}|${item.path}`}
              item={item}
              game={games.get(item.game)}
              speed={speeds.get(`${item.game}|${item.path}`) ?? 0}
              onOpenGame={onOpenGame}
              onStop={() => act(() => api.stop(item.game, item.path))}
            />
          ))}
        </ul>
      )}

      {history.length > 0 && (
        <div className="transfer-history">
          <div className="transfer-history-head">
            <button className="link-btn small" onClick={() => setShowHistory(!showHistory)} aria-expanded={showHistory}>
              {showHistory ? "Hide" : "Show"} recent ({history.length})
            </button>
            {showHistory && (
              <button className="btn ghost small" onClick={() => act(api.clearFinished)}>
                <Trash2 size={13} /> Clear
              </button>
            )}
          </div>
          {showHistory && (
            <ul className="queue">
              {history.map((item) => (
                <QueueRow
                  key={`${item.game}|${item.path}`}
                  item={item}
                  game={games.get(item.game)}
                  speed={0}
                  onOpenGame={onOpenGame}
                  onRetry={() => act(() => api.retry(item.game, item.path))}
                />
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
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
  else if (item.error && item.retryAt)
    detail = `${item.error} · trying again at ${new Date(item.retryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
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
      <span className="queue-state small">
        {item.state === "uploading" ? `${pct}%` : item.retryAt ? "Waiting" : STATE_LABEL[item.state]}
      </span>
      {onStop && (
        <button className="icon-btn danger" title={`Stop this ${item.direction}`} onClick={onStop}>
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
