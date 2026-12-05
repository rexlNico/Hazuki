import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Copy, ExternalLink, FolderOpen, LoaderCircle, Send, Trash2 } from "lucide-react";
import { ChampionIcon, ClipKindIcon } from "./Icons";
import VideoPlayer from "./VideoPlayer";
import CloudButton from "./CloudButton";
import { uploadOf, useCloudEnabled, useUploads } from "../uploads";
import {
  clipSrc,
  copyClip,
  deleteClip,
  deleteCloud,
  downloadCloud,
  DISCORD_LIMITS,
  listClips,
  onClipsReady,
  onGameSaved,
  openClip,
  queueName,
  revealClip,
  shareClip,
  uploadClip,
  type Clip,
  type ClipGroup,
  type ClipKind,
  type GameSummary,
} from "../api";

type KindFilter = "all" | ClipKind;

const KIND_FILTERS: [KindFilter, string][] = [
  ["all", "All clips"],
  ["auto", "Highlights"],
  ["hotkey", "Hotkey"],
  ["manual", "Edited"],
];

const KIND_NAME: Record<ClipKind, string> = { auto: "Highlight", hotkey: "Hotkey", manual: "Edited" };
const AUTOPLAY_KEY = "hazuki.clips.autoplay";

/** A clip together with the game it belongs to. */
interface Item {
  group: ClipGroup;
  clip: Clip;
}

const keyOf = (i: Item) => `${i.group.game.id}/${i.clip.file}`;

function loadAutoplay() {
  try {
    return localStorage.getItem(AUTOPLAY_KEY) === "1";
  } catch {
    return false;
  }
}

/** All clips of all games; games with several clips are grouped. */
export default function ClipsPage({ onOpenGame }: { onOpenGame: (id: string) => void }) {
  const [groups, setGroups] = useState<ClipGroup[] | null>(null);
  const [kind, setKind] = useState<KindFilter>("all");
  const [champion, setChampion] = useState("all");
  const [playing, setPlaying] = useState<string | null>(null);
  const [autoplay, setAutoplay] = useState(loadAutoplay);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [shareMenu, setShareMenu] = useState<string | null>(null);
  const [sharing, setSharing] = useState<string | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  const cloudEnabled = useCloudEnabled();
  const uploads = useUploads();

  const reload = useCallback(() => {
    listClips()
      .then(setGroups)
      .catch((e) => setError(String(e)));
  }, []);

  useEffect(() => {
    reload();
    const a = onClipsReady(reload);
    const b = onGameSaved(reload);
    return () => {
      a.then((fn) => fn());
      b.then((fn) => fn());
    };
  }, [reload]);

  const champions = useMemo(
    () => [...new Set((groups ?? []).map((g) => g.game.champion).filter((c): c is string => !!c))].sort(),
    [groups],
  );

  /** Groups after filtering, clips in game order. */
  const shown = useMemo(
    () =>
      (groups ?? [])
        .filter((g) => champion === "all" || g.game.champion === champion)
        .map((g) => ({
          ...g,
          clips: g.clips.filter((c) => kind === "all" || c.kind === kind).sort((a, b) => a.start - b.start),
        }))
        .filter((g) => g.clips.length > 0),
    [groups, champion, kind],
  );

  const items: Item[] = useMemo(() => shown.flatMap((group) => group.clips.map((clip) => ({ group, clip }))), [shown]);
  const playable = useMemo(() => items.filter((i) => !i.group.missing.includes(i.clip.file)), [items]);
  const total = groups?.reduce((n, g) => n + g.clips.length, 0) ?? 0;
  const current = playable.find((i) => keyOf(i) === playing) ?? null;

  // Continue with the next clip in the list when one ends.
  useEffect(() => {
    const v = video.current;
    if (!v || !autoplay || !current) return;
    const next = () => {
      const i = playable.findIndex((x) => keyOf(x) === keyOf(current));
      if (i >= 0 && i + 1 < playable.length) setPlaying(keyOf(playable[i + 1]));
    };
    v.addEventListener("ended", next);
    return () => v.removeEventListener("ended", next);
  }, [autoplay, current, playable]);

  const toggleAutoplay = (on: boolean) => {
    setAutoplay(on);
    try {
      localStorage.setItem(AUTOPLAY_KEY, on ? "1" : "0");
    } catch {
      /* not remembered */
    }
  };

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      setError(String(e));
    }
  };

  const share = (it: Item, mb: number) =>
    act(async () => {
      setShareMenu(null);
      setSharing(keyOf(it));
      try {
        await shareClip(it.group.game.id, it.clip.file, mb);
        setNotice(`“${it.clip.label}” (under ${mb} MB) is copied — paste it into Discord with Ctrl+V.`);
      } finally {
        setSharing(null);
      }
    });

  const copy = (it: Item) =>
    act(async () => {
      await copyClip(it.group.game.id, it.clip.file);
      setNotice(`“${it.clip.label}” is copied — paste it anywhere with Ctrl+V.`);
    });

  const remove = (it: Item) =>
    act(async () => {
      const msg = it.group.uploaded.includes(it.clip.file)
        ? `Delete clip “${it.clip.label}” from this PC? The cloud copy stays, so you can download it again.`
        : `Delete clip “${it.clip.label}”? This removes the file.`;
      if (!confirm(msg)) return;
      if (playing === keyOf(it)) setPlaying(null);
      await deleteClip(it.group.game.id, it.clip.file);
      reload();
    });

  const row = (it: Item, withGame: boolean) => {
    const { group, clip } = it;
    const key = keyOf(it);
    const id = group.game.id;
    const path = `clips/${clip.file}`;
    const remote = group.missing.includes(clip.file);
    return [
      <li key={key} className={`clips-row ${playing === key ? "active" : ""} ${withGame ? "solo" : ""} ${remote ? "cloud-only" : ""}`}>
        {withGame && <ResultBar game={group.game} />}
        {withGame ? <ChampionIcon name={group.game.champion} size={32} /> : <ClipKindIcon kind={clip.kind} />}
        <button
          className="clip-main"
          onClick={() => !remote && setPlaying(key)}
          disabled={remote}
          title={remote ? "Only in the cloud — download it to play" : "Play"}
        >
          <span className="clip-label">{clip.label}</span>
          <span className="muted small clip-meta" title={withGame ? `${group.game.champion ?? "Unknown"} · ${gameLine(group.game)}` : undefined}>
            {withGame ? `${group.game.champion ?? "Unknown"} · ${new Date(group.game.startedAt).toLocaleDateString()} · ` : ""}
            {KIND_NAME[clip.kind]} · {Math.round(clip.end - clip.start)}s
            {remote && " · only in cloud"}
          </span>
        </button>
        <span className="clip-actions">
          {cloudEnabled && (
            <CloudButton
              status={uploadOf(uploads, id, path)}
              uploaded={group.uploaded.includes(clip.file)}
              onUpload={() => uploadClip(id, clip.file)}
              onDelete={async () => {
                await deleteCloud(id, [path]);
                reload();
              }}
              local={!remote}
              onDownload={async () => {
                await downloadCloud(id, path);
                reload();
              }}
            />
          )}
          {!remote && (
            <>
              <button
                className={`icon-btn ${shareMenu === key ? "on" : ""}`}
                title="Send to Discord (makes a small copy and puts it on the clipboard)"
                disabled={sharing !== null}
                aria-expanded={shareMenu === key}
                onClick={() => setShareMenu(shareMenu === key ? null : key)}
              >
                {sharing === key ? <LoaderCircle size={15} className="spin" /> : <Send size={15} />}
              </button>
              <button className="icon-btn" title="Copy file (paste with Ctrl+V)" onClick={() => copy(it)}>
                <Copy size={15} />
              </button>
              <button className="icon-btn" title="Open in video player" onClick={() => act(() => openClip(id, clip.file))}>
                <ExternalLink size={15} />
              </button>
              <button className="icon-btn" title="Show in folder" onClick={() => act(() => revealClip(id, clip.file))}>
                <FolderOpen size={15} />
              </button>
              <button className="icon-btn danger" title="Delete clip" onClick={() => remove(it)}>
                <Trash2 size={15} />
              </button>
            </>
          )}
        </span>
      </li>,
      shareMenu === key && (
        <li key={`${key}-share`} className="share-row">
          <span className="muted small">Fit for</span>
          {DISCORD_LIMITS.map((l) => (
            <button key={l.mb} className="btn ghost small" onClick={() => share(it, l.mb)}>
              {l.label}
            </button>
          ))}
        </li>
      ),
    ];
  };

  return (
    <main className="app clips-layout">
      <section className="player-col">
        {current ? (
          <>
            <VideoPlayer key={keyOf(current)} src={clipSrc(current.group.clipsDir, current.clip.file)} videoRef={video} autoPlay />
            <div className="clip-now">
              <ChampionIcon name={current.group.game.champion} size={32} />
              <span className="game-main">
                <strong>{current.clip.label}</strong>
                <span className="muted small">
                  {current.group.game.champion ?? "Unknown"} · {gameLine(current.group.game)}
                </span>
              </span>
              <button className="btn ghost" onClick={() => onOpenGame(current.group.game.id)}>
                Open game
              </button>
            </div>
          </>
        ) : (
          <div className="clip-empty">
            <p className="muted">{total > 0 ? "Pick a clip to play it." : "No clips yet."}</p>
          </div>
        )}
      </section>

      <section className="card clips-card">
        <div className="card-head">
          <h2>Clips</h2>
          <span className="muted small">
            {items.length} of {total}
          </span>
        </div>
        <div className="filters">
          <select value={kind} onChange={(e) => setKind(e.target.value as KindFilter)}>
            {KIND_FILTERS.map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
          <select value={champion} onChange={(e) => setChampion(e.target.value)}>
            <option value="all">All champions</option>
            {champions.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
          <label className="check-inline small">
            <input type="checkbox" checked={autoplay} onChange={(e) => toggleAutoplay(e.target.checked)} />
            Play next automatically
          </label>
        </div>

        {groups == null ? (
          <p className="muted small">Loading…</p>
        ) : total === 0 ? (
          <p className="muted small">
            No clips yet. Open a game and cut its highlights into clips, or press the clip hotkey during a game.
          </p>
        ) : shown.length === 0 ? (
          <p className="muted small">No clips match these filters.</p>
        ) : (
          <ul className="clips-groups">
            {shown.map((g) =>
              g.clips.length === 1 ? (
                <li key={g.game.id}>
                  <ul className="clip-list">{row({ group: g, clip: g.clips[0] }, true)}</ul>
                </li>
              ) : (
                <li key={g.game.id} className="clips-group">
                  <button className="clips-group-head" onClick={() => onOpenGame(g.game.id)} title="Open game">
                    <ResultBar game={g.game} />
                    <ChampionIcon name={g.game.champion} size={32} />
                    <span className="game-main">
                      <strong>{g.game.champion ?? "Unknown"}</strong>
                      <span className="muted small">{gameLine(g.game)}</span>
                    </span>
                    <span className="muted small num">{g.clips.length} clips</span>
                  </button>
                  <ul className="clip-list">{g.clips.flatMap((clip) => row({ group: g, clip }, false))}</ul>
                </li>
              ),
            )}
          </ul>
        )}
        {sharing && <p className="muted small">Converting for Discord…</p>}
        {notice && <p className="ok-text small">{notice}</p>}
        {error && <p className="error small">{error}</p>}
      </section>
    </main>
  );
}

function ResultBar({ game }: { game: GameSummary }) {
  return <span className={`result-bar ${game.result === "Win" ? "win" : game.result === "Lose" ? "loss" : ""}`} />;
}

function gameLine(g: GameSummary) {
  const kda = g.kills != null ? `${g.kills}/${g.deaths ?? "–"}/${g.assists ?? "–"} · ` : "";
  return `${kda}${queueName(g.queueId)} · ${new Date(g.startedAt).toLocaleDateString()}`;
}
