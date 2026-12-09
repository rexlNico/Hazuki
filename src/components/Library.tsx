import { useEffect, useMemo, useState } from "react";
import { DATES, type DateFilter, type ResultFilter } from "../viewOptions";
import { ChampionIcon } from "./Icons";
import { ChevronDown, ChevronRight, CloudCheck, CloudOff, Search, Star, StickyNote, X } from "lucide-react";
import { useCloudEnabled } from "../uploads";
import {
  POSITIONS,
  formatBytes,
  formatDuration,
  formatTime,
  getViewDefaults,
  onGameEvent,
  onGameSaved,
  queueName,
  setFavorite,
  type GameEvent,
  type GameSummary,
  type Status,
} from "../api";

const MAX_FEED = 50;

type SortOrder = "newest" | "oldest" | "biggest";
const SORTS: [SortOrder, string][] = [
  ["newest", "Newest first"],
  ["oldest", "Oldest first"],
  ["biggest", "Biggest recordings"],
];

const RESULT_SEGMENTS: [ResultFilter, string][] = [
  ["all", "All"],
  ["Win", "Wins"],
  ["Lose", "Losses"],
];

const DATE_RANGES: Record<Exclude<DateFilter, "all">, number> = {
  today: 1,
  week: 7,
  month: 30,
};

/** Champion and queue filters live in the app, so the sidebar can set them too. */
export interface LibraryFilter {
  champion: string;
  queue: string;
}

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

/** A break longer than this between two games starts a new session. */
const SESSION_GAP_MS = 90 * 60_000;
const SESSIONS_KEY = "hazuki.library.sessions";
/** Losses in a row that count as a tilt warning. */
const TILT_STREAK = 3;

interface Session {
  /** Newest first, like the list. */
  games: GameSummary[];
  start: number;
  end: number;
}

interface Tally {
  wins: number;
  losses: number;
  /** Longest run of losses / wins in a row. */
  lossStreak: number;
  winStreak: number;
  /** The list ends on this many losses in a row. */
  endsOnLosses: number;
  /** LP won or lost, over the games that have it (null when none do). */
  lp: number | null;
}

/** Wins, losses, streaks and LP of some games (newest first). */
function tally(games: GameSummary[]): Tally {
  let run = 0,
    runKind = "",
    lossStreak = 0,
    winStreak = 0;
  for (const g of [...games].reverse()) {
    if (g.result !== "Win" && g.result !== "Lose") continue;
    run = g.result === runKind ? run + 1 : 1;
    runKind = g.result;
    if (runKind === "Lose") lossStreak = Math.max(lossStreak, run);
    else winStreak = Math.max(winStreak, run);
  }
  const lpGames = games.filter((g) => g.lpChange != null);
  return {
    wins: games.filter((g) => g.result === "Win").length,
    losses: games.filter((g) => g.result === "Lose").length,
    lossStreak,
    winStreak,
    endsOnLosses: runKind === "Lose" ? run : 0,
    lp: lpGames.length ? lpGames.reduce((sum, g) => sum + (g.lpChange ?? 0), 0) : null,
  };
}

const endOf = (g: GameSummary) => Date.parse(g.endedAt ?? g.startedAt);
const minutes = (g: GameSummary) => (g.endedAt ? (Date.parse(g.endedAt) - Date.parse(g.startedAt)) / 60_000 : 0);

/** Games (newest first) → play sessions (newest first). */
function groupSessions(games: GameSummary[]): Session[] {
  const out: GameSummary[][] = [];
  for (const g of games) {
    const current = out[out.length - 1];
    const later = current?.[current.length - 1];
    if (later && Date.parse(later.startedAt) - endOf(g) <= SESSION_GAP_MS) current.push(g);
    else out.push([g]);
  }
  return out.map((list) => ({
    games: list,
    start: Date.parse(list[list.length - 1].startedAt),
    end: endOf(list[0]),
  }));
}

function loadSessionsOn() {
  try {
    return localStorage.getItem(SESSIONS_KEY) !== "0";
  } catch {
    return true;
  }
}

/** "+18 LP" / "−15 LP", coloured. */
function LpChange({ lp, title }: { lp: number; title?: string }) {
  return (
    <span className={`lp-tag ${lp > 0 ? "win-text" : lp < 0 ? "loss-text" : "muted"}`} title={title}>
      {lp > 0 ? "+" : lp < 0 ? "−" : "±"}
      {Math.abs(lp)} LP
    </span>
  );
}

/** Win rate, KDA, CS per minute and LP of the games shown. */
function LibrarySummary({ games }: { games: GameSummary[] }) {
  const t = tally(games);
  const decided = t.wins + t.losses;
  const k = games.reduce((sum, g) => sum + (g.kills ?? 0) + (g.assists ?? 0), 0);
  const d = games.reduce((sum, g) => sum + (g.deaths ?? 0), 0);
  const withKda = games.some((g) => g.kills != null);
  const withCs = games.filter((g) => g.cs != null && minutes(g) > 0);
  const csMin = withCs.length ? withCs.reduce((sum, g) => sum + g.cs! / minutes(g), 0) / withCs.length : null;
  const rank = games.find((g) => g.rank)?.rank;
  return (
    <div className="lib-kpis">
      <div className="lib-kpi">
        <span>
          Win rate · {games.length} game{games.length === 1 ? "" : "s"}
        </span>
        <strong className="accent">{decided ? `${Math.round((t.wins / decided) * 100)}%` : "—"}</strong>
      </div>
      <div className="lib-kpi">
        <span>KDA</span>
        <strong>{withKda ? (k / Math.max(1, d)).toFixed(2) : "—"}</strong>
      </div>
      <div className="lib-kpi">
        <span>CS / min</span>
        <strong>{csMin != null ? csMin.toFixed(1) : "—"}</strong>
      </div>
      <div className="lib-kpi">
        <span>{rank ?? "Ranked LP"}</span>
        <strong>{t.lp != null ? <LpChange lp={t.lp} /> : "—"}</strong>
      </div>
    </div>
  );
}

/** Sessions opened or closed by hand, until the app closes (key: the session's first game). */
const sessionOpen = new Map<string, boolean>();
const sessionKey = (s: Session) => s.games[s.games.length - 1].id;
const isToday = (t: number) => new Date(t).toDateString() === new Date().toDateString();
const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

function dayLabel(t: number) {
  const d = new Date(t);
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (isToday(t)) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
}

/** Session row; the record, LP and streaks count only the games the filters show. */
function SessionHead({
  session: s,
  shown,
  open,
  onToggle,
}: {
  session: Session;
  shown: GameSummary[];
  open: boolean;
  onToggle: () => void;
}) {
  const count = s.games.length;
  const t = tally(shown);
  const filtered = shown.length < count;
  return (
    <div className="lib-session" role="row">
      <button className="lib-session-title" aria-expanded={open} onClick={onToggle} title={open ? "Hide these games" : "Show these games"}>
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <strong>{dayLabel(s.start)}</strong>
        <span className="muted">
          {clock(s.start)}–{clock(s.end)} · {count} game{count === 1 ? "" : "s"}
          {filtered ? ` (${shown.length} shown)` : ""}
        </span>
      </button>
      <span className="lib-session-right">
        {t.lossStreak >= TILT_STREAK ? (
          <span
            className="pill bad"
            title={t.endsOnLosses >= TILT_STREAK ? "The session ended on a losing streak" : "Longest losing streak this session"}
          >
            {t.lossStreak} losses in a row
          </span>
        ) : t.winStreak >= TILT_STREAK ? (
          <span className="pill ok">{t.winStreak} wins in a row</span>
        ) : null}
        {t.wins + t.losses > 0 && (
          <span className="num" title={filtered ? "Only the games shown" : undefined}>
            <span className="win-text">{t.wins}W</span> <span className="loss-text">{t.losses}L</span>
            {t.lp != null && (
              <>
                {" "}
                · <LpChange lp={t.lp} />
              </>
            )}
          </span>
        )}
      </span>
    </div>
  );
}

export default function Library({
  status,
  games,
  setGames,
  filter,
  setFilter,
  onOpen,
}: {
  status: Status | null;
  games: GameSummary[];
  setGames: (update: (list: GameSummary[]) => GameSummary[]) => void;
  filter: LibraryFilter;
  setFilter: (f: LibraryFilter) => void;
  onOpen: (id: string) => void;
}) {
  const [feed, setFeed] = useState<GameEvent[]>([]);
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [search, setSearch] = useState("");
  const { champion, queue } = filter;
  const [role, setRole] = useState("all");
  const [result, setResult] = useState<ResultFilter>("all");
  const [date, setDate] = useState<DateFilter>("all");
  const [sessionsOn, setSessionsOn] = useState(loadSessionsOn);
  const [sort, setSort] = useState<SortOrder>("newest");
  const toggleSessions = (on: boolean) => {
    setSessionsOn(on);
    try {
      localStorage.setItem(SESSIONS_KEY, on ? "1" : "0");
    } catch {
      /* not remembered */
    }
  };

  // Start with the default filters from the settings (the queue one is set by the app).
  useEffect(() => {
    getViewDefaults().then(({ library: d }) => {
      if (!d) return;
      if (d.role && d.role in POSITIONS) setRole(d.role);
      if (d.result === "Win" || d.result === "Lose") setResult(d.result);
      if (d.date && d.date in DATE_RANGES) setDate(d.date as DateFilter);
      if (d.favoritesOnly) setFavoritesOnly(true);
    });
  }, []);

  useEffect(() => {
    const unlisten = [
      onGameEvent((e) => setFeed((f) => [e, ...f].slice(0, MAX_FEED))),
      onGameSaved(() => setFeed([])),
    ];
    return () => unlisten.forEach((p) => p.then((fn) => fn()));
  }, []);

  const cloudEnabled = useCloudEnabled();

  const toggleFavorite = async (g: GameSummary) => {
    await setFavorite(g.id, !g.favorite);
    setGames((list) => list.map((x) => (x.id === g.id ? { ...x, favorite: !g.favorite } : x)));
  };

  const champions = useMemo(
    () => [...new Set(games.map((g) => g.champion).filter(Boolean) as string[])].sort(),
    [games],
  );
  const queues = useMemo(() => {
    const list = new Set(games.map((g) => g.queueId).filter((q) => q != null) as number[]);
    // Keep a default queue selectable even before a game of it exists.
    if (queue !== "all") list.add(Number(queue));
    return [...list];
  }, [games, queue]);

  const matching = games.filter(
    (g) =>
      (!favoritesOnly || g.favorite) &&
      matches(g, search) &&
      (champion === "all" || g.champion === champion) &&
      (queue === "all" || String(g.queueId) === queue) &&
      (role === "all" || g.position === role) &&
      (result === "all" || g.result === result) &&
      (date === "all" || Date.parse(g.startedAt) >= startOfDay(DATE_RANGES[date])),
  );
  const filtered =
    sort === "oldest"
      ? [...matching].reverse()
      : sort === "biggest"
        ? [...matching].sort((a, b) => (b.videoBytes ?? 0) - (a.videoBytes ?? 0))
        : matching;
  const shownBytes = filtered.reduce((sum, g) => sum + (g.videoBytes ?? 0), 0);
  // Sessions only make sense in time order (newest first).
  const grouped = sessionsOn && sort === "newest";

  const inGame = status?.gameId != null;

  const row = (g: GameSummary) => {
    const mins = minutes(g);
    const result = g.result === "Win" ? "win" : g.result === "Lose" ? "loss" : "";
    return (
      <div key={g.id} className="lib-row" role="row" onClick={() => onOpen(g.id)}>
        <span className={`lib-res ${result}`} aria-label={g.result ?? "No result"} />
        <span className="lib-champ">
          <ChampionIcon name={g.champion} size={24} />
          {/* The click goes up to the row. */}
          <button className="lib-name">
            {g.champion ?? "Unknown"}
          </button>
          {g.opponent && <span className="faint lib-vs">vs {g.opponent}</span>}
          {(g.notes || g.markerCount > 0) && <StickyNote size={13} className="note-flag" aria-label="Has notes" />}
          <button
            className={`lib-star ${g.favorite ? "on" : ""}`}
            title={g.favorite ? "Remove from favourites" : "Favourite (never auto-deleted)"}
            aria-pressed={g.favorite}
            onClick={(e) => {
              e.stopPropagation();
              toggleFavorite(g);
            }}
          >
            <Star size={13} fill={g.favorite ? "currentColor" : "none"} />
          </button>
        </span>
        <span className="muted lib-queue">
          {queueName(g.queueId)}
          {g.position && <span className="faint"> · {POSITIONS[g.position] ?? g.position}</span>}
        </span>
        <span className="num">
          {g.kills ?? "–"} / <span className="loss-text">{g.deaths ?? "–"}</span> / {g.assists ?? "–"}
        </span>
        <span className="num muted">
          {g.cs != null ? (
            <>
              {g.cs}
              {mins > 0 && <span className="faint"> ({(g.cs / mins).toFixed(1)})</span>}
            </>
          ) : (
            "—"
          )}
        </span>
        <span className="num muted">{formatDuration(g.startedAt, g.endedAt)}</span>
        <span className="num">
          {g.lpChange != null ? <LpChange lp={g.lpChange} title={g.rank ? `${g.rank} after this game` : undefined} /> : ""}
        </span>
        <span className="num muted lib-moments">
          {g.highlightCount} <span className="faint">hl</span>
          {g.clipCount > 0 && (
            <>
              {" "}
              · {g.clipCount} <span className="faint">clip{g.clipCount === 1 ? "" : "s"}</span>
            </>
          )}
        </span>
        <span className="num muted" title={new Date(g.startedAt).toLocaleString()}>
          {sort === "biggest" && g.videoBytes > 0
            ? formatBytes(g.videoBytes)
            : grouped
              ? clock(Date.parse(g.startedAt))
              : new Date(g.startedAt).toLocaleDateString(undefined, { day: "numeric", month: "short" }) +
                " " +
                clock(Date.parse(g.startedAt))}
        </span>
        {cloudEnabled && <CloudStatus game={g} />}
      </div>
    );
  };

  // Sessions come from all games (so a filter doesn't split one); only matching games are listed.
  const sessions = useMemo(() => groupSessions(games), [games]);
  const filteredIds = new Set(filtered.map((g) => g.id));
  const shownSessions = sessions
    .map((sess) => ({ ...sess, shown: sess.games.filter((g) => filteredIds.has(g.id)) }))
    .filter((sess) => sess.shown.length > 0);
  // Today's sessions start open, older ones closed; with a filter or search
  // on, all start open so the matches aren't hidden.
  const [, rerender] = useState(0);
  const narrowed = matching.length < games.length;
  const isOpen = (sess: Session) => sessionOpen.get(sessionKey(sess)) ?? (narrowed || isToday(sess.end));
  const toggleSession = (sess: Session) => {
    sessionOpen.set(sessionKey(sess), !isOpen(sess));
    rerender((n) => n + 1);
  };

  return (
    <main className="app lib">
      {inGame && (
        <section className="pane live-pane">
          <h4>
            Current game <span className="num">{status?.eventCount} events</span>
          </h4>
          <p className="live-game">
            <ChampionIcon name={status?.champion} size={28} />
            {status?.champion ?? "Loading…"} · {queueName(status?.queueId ?? null)}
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

      <div className="lib-toolbar">
        <label className="lib-search">
          <Search size={15} className="faint" />
          <input
            type="search"
            placeholder="Search champions, opponents, notes…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <div className="seg" role="group" aria-label="Result">
          {RESULT_SEGMENTS.map(([value, label]) => (
            <button key={value} className={result === value ? "on" : ""} aria-pressed={result === value} onClick={() => setResult(value)}>
              {label}
            </button>
          ))}
        </div>
        <button className={`lib-chip ${favoritesOnly ? "on" : ""}`} aria-pressed={favoritesOnly} onClick={() => setFavoritesOnly(!favoritesOnly)}>
          <Star size={13} fill={favoritesOnly ? "currentColor" : "none"} /> Favourites
        </button>
      </div>

      <div className="lib-toolbar lib-filters">
        <select value={champion} onChange={(e) => setFilter({ ...filter, champion: e.target.value })} aria-label="Champion">
          <option value="all">All champions</option>
          {champions.map((c) => (
            <option key={c}>{c}</option>
          ))}
        </select>
        <select value={queue} onChange={(e) => setFilter({ ...filter, queue: e.target.value })} aria-label="Queue">
          <option value="all">All queues</option>
          {queues.map((q) => (
            <option key={q} value={q}>
              {queueName(q)}
            </option>
          ))}
        </select>
        <select value={role} onChange={(e) => setRole(e.target.value)} aria-label="Role">
          <option value="all">All roles</option>
          {Object.entries(POSITIONS).map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
        <select value={date} onChange={(e) => setDate(e.target.value as DateFilter)} aria-label="Date">
          {DATES.map((d) => (
            <option key={d.value} value={d.value}>
              {d.label}
            </option>
          ))}
        </select>
        <select value={sort} onChange={(e) => setSort(e.target.value as SortOrder)} aria-label="Sort">
          {SORTS.map(([v, label]) => (
            <option key={v} value={v}>
              {label}
            </option>
          ))}
        </select>
        <label
          className={`toggle inline-toggle ${sort !== "newest" ? "disabled" : ""}`}
          title={sort === "newest" ? "Group games played close together (less than 90 minutes apart)" : "Sessions show when sorted newest first"}
        >
          <input type="checkbox" checked={sessionsOn} onChange={(e) => toggleSessions(e.target.checked)} />
          Sessions
        </label>
        {(champion !== "all" || queue !== "all") && (
          <button className="lib-chip on" onClick={() => setFilter({ champion: "all", queue: "all" })} title="Clear the champion and queue filter">
            {[champion !== "all" && champion, queue !== "all" && queueName(Number(queue))].filter(Boolean).join(" · ")}
            <X size={13} />
          </button>
        )}
        <span className="muted small lib-count num">
          {filtered.length} of {games.length}
          {shownBytes > 0 && ` · ${formatBytes(shownBytes)}`}
        </span>
      </div>

      {filtered.length > 0 && <LibrarySummary games={filtered} />}

      {filtered.length === 0 ? (
        <p className="muted empty">
          {games.length === 0 ? "No games yet — start a game and it will appear here." : "No games match these filters."}
        </p>
      ) : (
        <div className={`lib-table ${cloudEnabled ? "with-cloud" : ""}`} role="table" aria-label="Recorded games">
          <div className="lib-row lib-head" role="row">
            <span />
            <span>Champion</span>
            <span className="lib-queue">Queue</span>
            <span>KDA</span>
            <span>CS</span>
            <span>Length</span>
            <span>LP</span>
            <span className="lib-moments">Moments</span>
            <span>{sort === "biggest" ? "Size" : "Time"}</span>
            {cloudEnabled && <span />}
          </div>
          {grouped
            ? shownSessions.flatMap((sess) => [
                <SessionHead
                  key={`s-${sessionKey(sess)}`}
                  session={sess}
                  shown={sess.shown}
                  open={isOpen(sess)}
                  onToggle={() => toggleSession(sess)}
                />,
                ...(isOpen(sess) ? sess.shown.map(row) : []),
              ])
            : filtered.map(row)}
        </div>
      )}
    </main>
  );
}

/** Green cloud when the full recording is backed up, grey when it isn't yet; nothing without a recording. */
function CloudStatus({ game: g }: { game: GameSummary }) {
  if (!g.cloudVideo) {
    if (!g.hasVideo) return <span className="cloud-status" />;
    return (
      <span className="cloud-status none" title="Full recording is not in the cloud">
        <CloudOff size={15} />
      </span>
    );
  }
  const clips = g.clipCount ? ` · ${g.cloudClips} of ${g.clipCount} clips too` : "";
  return (
    <span className="cloud-status full" title={`Full recording is in the cloud${clips}`}>
      <CloudCheck size={15} />
    </span>
  );
}

/** Every word of the search appears in the champion, opponent, queue, notes or either team. */
function matches(g: GameSummary, search: string): boolean {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const players = [...(g.teams?.ally ?? []), ...(g.teams?.enemy ?? [])].join(" ");
  const role = g.position ? POSITIONS[g.position] ?? "" : "";
  const text = `${g.champion ?? ""} ${g.opponent ?? ""} ${role} ${queueName(g.queueId)} ${g.notes} ${players}`.toLowerCase();
  return words.every((w) => text.includes(w));
}
