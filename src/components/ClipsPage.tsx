import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Clapperboard, Copy, ExternalLink, FolderOpen, LoaderCircle, Pencil, Send, Trash2 } from "lucide-react";
import { ChampionIcon } from "./Icons";
import Thumb from "./Thumb";
import VideoPlayer from "./VideoPlayer";
import ClipTrim from "./ClipTrim";
import ClipName from "./ClipName";
import CloudButton from "./CloudButton";
import { uploadOf, useCloudEnabled, useDownloads, useUploads } from "../uploads";
import {
  clipSrc,
  copyClip,
  deleteClip,
  deleteMontage,
  fileSrc,
  listMontages,
  makeMontage,
  montageAction,
  deleteCloud,
  downloadCloud,
  DISCORD_LIMITS,
  listClips,
  onClipsReady,
  onGameSaved,
  openClip,
  queueName,
  renameClip,
  revealClip,
  shareClip,
  uploadClip,
  type Clip,
  type ClipGroup,
  type ClipKind,
  type GameSummary,
  type Montage,
} from "../api";

type KindFilter = "all" | ClipKind;

const KIND_FILTERS: [KindFilter, string][] = [
  ["all", "All clips"],
  ["auto", "Highlights"],
  ["hotkey", "Hotkey"],
  ["manual", "Edited"],
];

type SortOrder = "newest" | "oldest" | "longest" | "shortest";
const SORTS: [SortOrder, string][] = [
  ["newest", "Newest games"],
  ["oldest", "Oldest games"],
  ["longest", "Longest clips"],
  ["shortest", "Shortest clips"],
];
type ResultFilter = "all" | "Win" | "Lose";

const clipLength = (c: Clip) => c.end - c.start;

const KIND_NAME: Record<ClipKind, string> = { auto: "Highlight", hotkey: "Hotkey", manual: "Edited" };
const AUTOPLAY_KEY = "hazuki.clips.autoplay";
const COLLAPSED_KEY = "hazuki.clips.collapsed";

/** Groups (game ids, or "montages") the user folded away. */
function loadCollapsed(): Set<string> {
  try {
    const v = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]");
    return new Set(Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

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
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<SortOrder>("newest");
  const [result, setResult] = useState<ResultFilter>("all");
  const [playing, setPlaying] = useState<string | null>(null);
  const [autoplay, setAutoplay] = useState(loadAutoplay);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [shareMenu, setShareMenu] = useState<string | null>(null);
  const [sharing, setSharing] = useState<string | null>(null);
  /** Clip (key) whose name is being edited. */
  const [renaming, setRenaming] = useState<string | null>(null);
  const [montages, setMontages] = useState<Montage[]>([]);
  /** Montage picking: clip keys in the order they were picked. */
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const [fade, setFade] = useState(true);
  const [making, setMaking] = useState(false);
  const [collapsed, setCollapsed] = useState(loadCollapsed);
  const video = useRef<HTMLVideoElement>(null);
  const cloudEnabled = useCloudEnabled();
  const uploads = useUploads();
  const downloads = useDownloads();

  const reload = useCallback(() => {
    listClips()
      .then(setGroups)
      .catch((e) => setError(String(e)));
    listMontages()
      .then(setMontages)
      .catch(() => {});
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

  /** Groups after filtering and sorting (clips in game order unless sorted by length). */
  const shown = useMemo(() => {
    const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const byLength = sort === "longest" || sort === "shortest";
    const dir = sort === "shortest" ? 1 : -1;
    const list = (groups ?? [])
      .filter((g) => champion === "all" || g.game.champion === champion)
      .filter((g) => result === "all" || g.game.result === result)
      .map((g) => {
        const gameText = [g.game.champion, queueName(g.game.queueId), g.game.result === "Win" ? "win" : g.game.result === "Lose" ? "loss" : ""]
          .join(" ")
          .toLowerCase();
        const clips = g.clips
          .filter((c) => kind === "all" || c.kind === kind)
          .filter((c) => {
            const text = `${gameText} ${c.label} ${KIND_NAME[c.kind]}`.toLowerCase();
            return words.every((w) => text.includes(w));
          })
          .sort(byLength ? (a, b) => dir * (clipLength(a) - clipLength(b)) : (a, b) => a.start - b.start);
        return { ...g, clips };
      })
      .filter((g) => g.clips.length > 0);
    if (byLength) {
      // Game with the longest (or shortest) clip first.
      list.sort((a, b) => dir * (clipLength(a.clips[0]) - clipLength(b.clips[0])));
    } else if (sort === "oldest") {
      list.reverse();
    }
    return list;
  }, [groups, champion, kind, search, sort, result]);

  const items: Item[] = useMemo(() => shown.flatMap((group) => group.clips.map((clip) => ({ group, clip }))), [shown]);
  const playable = useMemo(() => items.filter((i) => !i.group.missing.includes(i.clip.file)), [items]);
  const total = groups?.reduce((n, g) => n + g.clips.length, 0) ?? 0;
  const current = playable.find((i) => keyOf(i) === playing) ?? null;
  const currentMontage = montages.find((m) => `m:${m.file}` === playing) ?? null;
  const pickedItems = picked.map((k) => playable.find((i) => keyOf(i) === k)).filter((i): i is Item => !!i);

  const togglePick = (key: string) =>
    setPicked((p) => (p.includes(key) ? p.filter((k) => k !== key) : [...p, key]));

  const stopPicking = () => {
    setPicking(false);
    setPicked([]);
  };

  const createMontage = () =>
    act(async () => {
      setMaking(true);
      try {
        const parts = pickedItems.map((i) => ({ id: i.group.game.id, file: i.clip.file }));
        const m = await makeMontage(parts, title.trim() || "Montage", fade);
        stopPicking();
        setTitle("");
        reload();
        setPlaying(`m:${m.file}`);
        setNotice(`Montage “${m.title}” is ready.`);
      } finally {
        setMaking(false);
      }
    });

  const removeMontage = (m: Montage) =>
    act(async () => {
      if (!confirm(`Delete montage “${m.title}”? This removes the file.`)) return;
      if (playing === `m:${m.file}`) setPlaying(null);
      await deleteMontage(m.file);
      reload();
    });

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

  const storeCollapsed = (next: Set<string>) => {
    setCollapsed(next);
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
    } catch {
      /* not remembered */
    }
  };
  const toggleGroup = (key: string) => {
    const next = new Set(collapsed);
    if (!next.delete(key)) next.add(key);
    storeCollapsed(next);
  };
  const groupKeys = [...(montages.length > 0 ? ["montages"] : []), ...shown.filter((g) => g.clips.length > 1).map((g) => g.game.id)];
  const allCollapsed = groupKeys.length > 0 && groupKeys.every((k) => collapsed.has(k));

  // Autoplay into a folded game opens it, so the playing clip stays visible.
  useEffect(() => {
    if (current && collapsed.has(current.group.game.id)) {
      const next = new Set(collapsed);
      next.delete(current.group.game.id);
      storeCollapsed(next);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.group.game.id]);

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
    const order = picked.indexOf(key);
    return [
      <li key={key} className={`clips-row ${playing === key ? "active" : ""} ${withGame ? "solo" : ""} ${remote ? "cloud-only" : ""}`}>
        {picking && (
          <button
            className={`pick ${order >= 0 ? "on" : ""}`}
            disabled={remote}
            title={remote ? "Download it first" : order >= 0 ? "Remove from the montage" : "Add to the montage"}
            onClick={() => togglePick(key)}
          >
            {order >= 0 ? order + 1 : ""}
          </button>
        )}
        {withGame && <ResultBar game={group.game} />}
        <Thumb id={id} clip={clip.file} width={withGame ? 88 : 80} />
        {renaming === key ? (
          <span className="clip-main">
            <ClipName
              label={clip.label}
              onSave={(label) =>
                act(async () => {
                  await renameClip(id, clip.file, label);
                  reload();
                })
              }
              onClose={() => setRenaming(null)}
            />
          </span>
        ) : (
        <button
          className="clip-main"
          onClick={() => !remote && setPlaying(key)}
          onDoubleClick={() => setRenaming(key)}
          disabled={remote}
          title={remote ? "Only in the cloud — download it to play" : "Play (double-click to rename)"}
        >
          <span className="clip-label">{clip.label}</span>
          <span className="muted small clip-meta" title={withGame ? `${group.game.champion ?? "Unknown"} · ${gameLine(group.game)}` : undefined}>
            {withGame ? `${group.game.champion ?? "Unknown"} · ${new Date(group.game.startedAt).toLocaleDateString()} · ` : ""}
            {KIND_NAME[clip.kind]} · {Math.round(clip.end - clip.start)}s
            {remote && " · only in cloud"}
          </span>
        </button>
        )}
        <span className="clip-actions">
          <button className="icon-btn" title="Rename" onClick={() => setRenaming(key)}>
            <Pencil size={15} />
          </button>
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
              onDownload={() => downloadCloud(id, path)}
              download={uploadOf(downloads, id, path)}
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
        {currentMontage ? (
          <>
            <VideoPlayer key={playing ?? ""} src={fileSrc(currentMontage.path)} videoRef={video} autoPlay />
            <div className="clip-now">
              <Clapperboard size={28} className="montage-icon" />
              <span className="game-main">
                <strong>{currentMontage.title}</strong>
                <span className="muted small">Montage · {montageLine(currentMontage)}</span>
              </span>
            </div>
          </>
        ) : current ? (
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
            <ClipTrim
              key={`trim-${keyOf(current)}`}
              game={current.group.game.id}
              file={current.clip.file}
              label={current.clip.label}
              length={clipLength(current.clip)}
              videoRef={video}
              onSaved={reload}
              onNotice={(msg) => {
                setError(null);
                setNotice(msg);
              }}
              onError={setError}
            />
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
          <span className="clips-head-right">
            <span className="muted small">
              {items.length} of {total}
            </span>
            {groupKeys.length > 1 && (
              <button
                className="btn ghost small"
                onClick={() => storeCollapsed(allCollapsed ? new Set() : new Set([...collapsed, ...groupKeys]))}
              >
                {allCollapsed ? "Expand all" : "Collapse all"}
              </button>
            )}
            {!picking && playable.length >= 2 && (
              <button className="btn ghost small" onClick={() => setPicking(true)}>
                <Clapperboard size={14} /> Make montage
              </button>
            )}
          </span>
        </div>
        {picking && (
          <div className="montage-bar">
            <p className="small">
              {picked.length === 0
                ? "Tick clips in the order they should play."
                : `${picked.length} clip${picked.length === 1 ? "" : "s"} picked`}
            </p>
            <div className="montage-controls">
              <input
                type="text"
                className="input"
                placeholder="Montage title"
                value={title}
                maxLength={60}
                onChange={(e) => setTitle(e.target.value)}
              />
              <label className="check-inline small">
                <input type="checkbox" checked={fade} onChange={(e) => setFade(e.target.checked)} />
                Fade between clips
              </label>
              <button className="btn" disabled={pickedItems.length < 2 || making} onClick={createMontage}>
                {making ? "Making…" : "Create"}
              </button>
              <button className="btn ghost" disabled={making} onClick={stopPicking}>
                Cancel
              </button>
            </div>
            {making && <p className="muted small">Joining {pickedItems.length} clips… this can take a minute.</p>}
          </div>
        )}
        <div className="filters">
          <input
            type="search"
            className="input clip-search"
            placeholder="Search clips…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Search clips"
          />
          <select value={sort} onChange={(e) => setSort(e.target.value as SortOrder)} aria-label="Sort">
            {SORTS.map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
          <select value={result} onChange={(e) => setResult(e.target.value as ResultFilter)} aria-label="Result">
            <option value="all">Wins & losses</option>
            <option value="Win">Wins</option>
            <option value="Lose">Losses</option>
          </select>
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
            {montages.length > 0 && !picking && (
              <li className="clips-group">
                <div className="clips-group-head">
                  <button
                    className="clips-group-toggle"
                    aria-expanded={!collapsed.has("montages")}
                    onClick={() => toggleGroup("montages")}
                  >
                    {collapsed.has("montages") ? <ChevronRight size={16} /> : <ChevronDown size={16} />}
                    <Clapperboard size={20} className="montage-icon" />
                    <span className="game-main">
                      <strong>Montages</strong>
                    </span>
                    <span className="muted small num">{montages.length}</span>
                  </button>
                </div>
                {!collapsed.has("montages") && (
                <ul className="clip-list">
                  {montages.map((m) => (
                    <li key={m.file} className={playing === `m:${m.file}` ? "active" : ""}>
                      <button className="clip-main" onClick={() => setPlaying(`m:${m.file}`)} title="Play">
                        <span className="clip-label">{m.title}</span>
                        <span className="muted small">{montageLine(m)}</span>
                      </button>
                      <span className="clip-actions">
                        <button
                          className="icon-btn"
                          title="Copy file (paste with Ctrl+V)"
                          onClick={() =>
                            act(async () => {
                              await montageAction(m.file, "copy");
                              setNotice(`“${m.title}” is copied — paste it anywhere with Ctrl+V.`);
                            })
                          }
                        >
                          <Copy size={15} />
                        </button>
                        <button className="icon-btn" title="Open in video player" onClick={() => act(() => montageAction(m.file, "open"))}>
                          <ExternalLink size={15} />
                        </button>
                        <button className="icon-btn" title="Show in folder" onClick={() => act(() => montageAction(m.file, "reveal"))}>
                          <FolderOpen size={15} />
                        </button>
                        <button className="icon-btn danger" title="Delete montage" onClick={() => removeMontage(m)}>
                          <Trash2 size={15} />
                        </button>
                      </span>
                    </li>
                  ))}
                </ul>
                )}
              </li>
            )}
            {shown.map((g) =>
              g.clips.length === 1 ? (
                <li key={g.game.id}>
                  <ul className="clip-list">{row({ group: g, clip: g.clips[0] }, true)}</ul>
                </li>
              ) : (
                <li key={g.game.id} className="clips-group">
                  <div className="clips-group-head">
                    <button
                      className="clips-group-toggle"
                      aria-expanded={!collapsed.has(g.game.id)}
                      title={collapsed.has(g.game.id) ? "Show clips" : "Hide clips"}
                      onClick={() => toggleGroup(g.game.id)}
                    >
                      {collapsed.has(g.game.id) ? <ChevronRight size={16} /> : <ChevronDown size={16} />}
                      <ResultBar game={g.game} />
                      <ChampionIcon name={g.game.champion} size={32} />
                      <span className="game-main">
                        <strong>{g.game.champion ?? "Unknown"}</strong>
                        <span className="muted small">{gameLine(g.game)}</span>
                      </span>
                      <span className="muted small num">{g.clips.length} clips</span>
                    </button>
                    <button className="icon-btn" title="Open game" onClick={() => onOpenGame(g.game.id)}>
                      <ExternalLink size={15} />
                    </button>
                  </div>
                  {!collapsed.has(g.game.id) && (
                    <ul className="clip-list">{g.clips.flatMap((clip) => row({ group: g, clip }, false))}</ul>
                  )}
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

function montageLine(m: Montage) {
  return `${(m.bytes / 1e6).toFixed(m.bytes < 1e8 ? 1 : 0)} MB · ${new Date(m.createdAt).toLocaleDateString()}`;
}

function gameLine(g: GameSummary) {
  const kda = g.kills != null ? `${g.kills}/${g.deaths ?? "–"}/${g.assists ?? "–"} · ` : "";
  return `${kda}${queueName(g.queueId)} · ${new Date(g.startedAt).toLocaleDateString()}`;
}
