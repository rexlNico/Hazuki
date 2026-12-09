import { useEffect, useMemo, useState } from "react";
import { DATES, RESULTS, type DateFilter, type ResultFilter } from "../viewOptions";
import { ChampionIcon } from "./Icons";
import { ChevronDown, ChevronRight, CloudCheck, CloudOff, StickyNote } from "lucide-react";
import { useCloudEnabled } from "../uploads";
import {
  POSITIONS,
  formatBytes,
  formatDuration,
  formatTime,
  getViewDefaults,
  listGames,
  onClipsReady,
  onGameEvent,
  onGameSaved,
  onStorageChanged,
  queueName,
  recordingsRoot,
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

/** Win rate, KDA, LP and size of the games shown. */
function LibrarySummary({ games, bytes }: { games: GameSummary[]; bytes: number }) {
  const t = tally(games);
  const decided = t.wins + t.losses;
  const k = games.reduce((sum, g) => sum + (g.kills ?? 0) + (g.assists ?? 0), 0);
  const d = games.reduce((sum, g) => sum + (g.deaths ?? 0), 0);
  const withKda = games.some((g) => g.kills != null);
  return (
    <div className="lib-kpis">
      <div className="lib-kpi">
        <span>Win rate · {games.length} game{games.length === 1 ? "" : "s"}</span>
        <strong className="accent">{decided ? `${Math.round((t.wins / decided) * 100)}%` : "—"}</strong>
      </div>
      <div className="lib-kpi">
        <span>KDA</span>
        <strong>{withKda ? (k / Math.max(1, d)).toFixed(2) : "—"}</strong>
      </div>
      <div className="lib-kpi">
        <span>Ranked LP</span>
        <strong>{t.lp != null ? <LpChange lp={t.lp} /> : "—"}</strong>
      </div>
      <div className="lib-kpi">
        <span>Recordings</span>
        <strong>{bytes > 0 ? formatBytes(bytes) : "—"}</strong>
      </div>
    </div>
  );
}

/** Session header; the record, LP and streaks count only the games the filters show. */
/** Sessions opened or closed by hand, until the app closes (key: the session's first game). */
const sessionOpen = new Map<string, boolean>();
const sessionKey = (s: Session) => s.games[s.games.length - 1].id;
const isToday = (t: number) => new Date(t).toDateString() === new Date().toDateString();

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
  const day = new Date(s.start).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
  const time = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const count = s.games.length;
  const t = tally(shown);
  const filtered = shown.length < count;
  return (
    <li className="session-head">
      <button className="session-title" aria-expanded={open} onClick={onToggle} title={open ? "Hide these games" : "Show these games"}>
        {open ? <ChevronDown size={16} className="session-chevron" /> : <ChevronRight size={16} className="session-chevron" />}
        <strong>{day}</strong>
        <span className="muted small">
          {time(s.start)}–{time(s.end)} · {count} game{count === 1 ? "" : "s"}
          {filtered ? ` (${shown.length} shown)` : ""}
        </span>
      </button>
      {t.wins + t.losses > 0 && (
        <span className="session-record num" title={filtered ? "Only the games shown" : undefined}>
          <span className="win-text">{t.wins}W</span> <span className="loss-text">{t.losses}L</span>
          {t.lp != null && <> · <LpChange lp={t.lp} /></>}
        </span>
      )}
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
    </li>
  );
}

export default function Library({ status, onOpen }: { status: Status | null; onOpen: (id: string) => void }) {
  const [feed, setFeed] = useState<GameEvent[]>([]);
  const [games, setGames] = useState<GameSummary[]>([]);
  const [root, setRoot] = useState("");
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [search, setSearch] = useState("");

  const [champion, setChampion] = useState("all");
  const [queue, setQueue] = useState("all");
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

  // Start with the default filters from the settings.
  useEffect(() => {
    getViewDefaults().then(({ library: d }) => {
      if (!d) return;
      if (d.queue) setQueue(d.queue);
      if (d.role && d.role in POSITIONS) setRole(d.role);
      if (d.result === "Win" || d.result === "Lose") setResult(d.result);
      if (d.date && d.date in DATE_RANGES) setDate(d.date as DateFilter);
      if (d.favoritesOnly) setFavoritesOnly(true);
    });
  }, []);

  useEffect(() => {
    const refresh = () => listGames().then(setGames);
    refresh();
    recordingsRoot().then(setRoot);

    const unlisten = [
      onStorageChanged(refresh),
      onClipsReady(refresh),
      onGameEvent((e) => setFeed((f) => [e, ...f].slice(0, MAX_FEED))),
      onGameSaved(() => {
        setFeed([]);
        listGames().then(setGames);
      }),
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

  const gameItem = (g: GameSummary) => (
    <li key={g.id} className="game-item">
      <button
        className={`star ${g.favorite ? "on" : ""}`}
        title={g.favorite ? "Remove from favourites" : "Favourite (never auto-deleted)"}
        onClick={() => toggleFavorite(g)}
      >
        {g.favorite ? "★" : "☆"}
      </button>
      <button className="game-row" onClick={() => onOpen(g.id)}>
        <span className={`result-bar ${g.result === "Win" ? "win" : g.result === "Lose" ? "loss" : ""}`} />
        <ChampionIcon name={g.champion} size={40} />
        <span className="game-main">
          <strong>
            {g.champion ?? "Unknown"}
            {(g.notes || g.markerCount > 0) && (
              <StickyNote size={13} className="note-flag" aria-label="Has notes" />
            )}
          </strong>
          <span className="muted">
            {g.position && <span className="role-tag">{POSITIONS[g.position] ?? g.position}</span>}
            {queueName(g.queueId)}
            {g.lpChange != null && (
              <>
                {" "}
                <LpChange lp={g.lpChange} title={g.rank ? `${g.rank} after this game` : undefined} />
              </>
            )}{" "}
            · {new Date(g.startedAt).toLocaleString()}
            {g.videoBytes > 0 && <span className={sort === "biggest" ? "size-tag strong" : "size-tag"}> · {formatBytes(g.videoBytes)}</span>}
          </span>
        </span>
        <TeamComps game={g} />
        <span className="kda">
          {g.kills ?? "–"} / <span className="deaths">{g.deaths ?? "–"}</span> / {g.assists ?? "–"}
        </span>
        <span className="muted num">{formatDuration(g.startedAt, g.endedAt)}</span>
        <span className="muted num">
          {g.clipCount > 0
            ? `${g.clipCount} clip${g.clipCount === 1 ? "" : "s"}`
            : `${g.highlightCount} highlight${g.highlightCount === 1 ? "" : "s"}`}
        </span>
        {cloudEnabled && <CloudStatus game={g} />}
      </button>
    </li>
  );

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
    <main className="app">
      {inGame && (
        <section className="card">
          <h2>Current game</h2>
          <p className="live-game">
            <ChampionIcon name={status?.champion} size={28} />
            {status?.champion ?? "Loading…"} · {queueName(status?.queueId ?? null)} · {status?.eventCount} events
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
            {shownBytes > 0 && ` · ${formatBytes(shownBytes)} of recordings`}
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
          <select value={role} onChange={(e) => setRole(e.target.value)} aria-label="Role">
            <option value="all">All roles</option>
            {Object.entries(POSITIONS).map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <select value={result} onChange={(e) => setResult(e.target.value as ResultFilter)}>
            {RESULTS.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
          </select>
          <select value={date} onChange={(e) => setDate(e.target.value as DateFilter)}>
            {DATES.map((d) => (
              <option key={d.value} value={d.value}>
                {d.label}
              </option>
            ))}
          </select>
          <label className="toggle inline-toggle">
            <input type="checkbox" checked={favoritesOnly} onChange={(e) => setFavoritesOnly(e.target.checked)} />
            ★ Favourites
          </label>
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
          <input
            type="search"
            className="input search"
            placeholder="Search champions, notes…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        {filtered.length > 0 && <LibrarySummary games={filtered} bytes={shownBytes} />}

        {filtered.length === 0 ? (
          <p className="muted empty">
            {games.length === 0 ? "No games yet — start a game and it will appear here." : "No games match these filters."}
          </p>
        ) : (
          <ul className="game-list">
            {grouped
              ? shownSessions.flatMap((sess) => [
                  <SessionHead
                    key={`s-${sessionKey(sess)}`}
                    session={sess}
                    shown={sess.shown}
                    open={isOpen(sess)}
                    onToggle={() => toggleSession(sess)}
                  />,
                  ...(isOpen(sess) ? sess.shown.map(gameItem) : []),
                ])
              : filtered.map(gameItem)}
          </ul>
        )}
      </section>
    </main>
  );
}

/** Cloud backup state of a game: everything / part / nothing uploaded. */
/** Green cloud when the full recording is backed up, grey when it isn't yet; nothing without a recording. */
function CloudStatus({ game: g }: { game: GameSummary }) {
  if (!g.cloudVideo) {
    if (!g.hasVideo) return <span className="cloud-status" />;
    return (
      <span className="cloud-status none" title="Full recording is not in the cloud">
        <CloudOff size={16} />
      </span>
    );
  }
  const clips = g.clipCount ? ` · ${g.cloudClips} of ${g.clipCount} clips too` : "";
  return (
    <span className="cloud-status full" title={`Full recording is in the cloud${clips}`}>
      <CloudCheck size={16} />
    </span>
  );
}

/** Every word of the search appears in the champion, queue, notes or either team. */
function matches(g: GameSummary, search: string): boolean {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const players = [...(g.teams?.ally ?? []), ...(g.teams?.enemy ?? [])].join(" ");
  const role = g.position ? POSITIONS[g.position] ?? "" : "";
  const text = `${g.champion ?? ""} ${role} ${queueName(g.queueId)} ${g.notes} ${players}`.toLowerCase();
  return words.every((w) => text.includes(w));
}

/** Both teams' champions in lane order: your team on top, the enemy below. */
function TeamComps({ game }: { game: GameSummary }) {
  if (!game.teams || (game.teams.ally.length <= 1 && game.teams.enemy.length === 0)) return <span />;
  const row = (list: string[], side: "ally" | "enemy") => (
    <span className={`team-row ${side}`} aria-label={side === "ally" ? "Your team" : "Enemy team"}>
      {list.map((c, i) => (
        <span key={i} className={`team-champ ${side === "ally" && c === game.champion ? "me" : ""}`} title={c}>
          <ChampionIcon name={c} size={20} />
        </span>
      ))}
    </span>
  );
  return (
    <span className="teams">
      {row(game.teams.ally, "ally")}
      {row(game.teams.enemy, "enemy")}
    </span>
  );
}
