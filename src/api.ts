import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface Status {
  clientConnected: boolean;
  phase: string | null;
  recording: boolean;
  gameId: string | null;
  champion: string | null;
  queueId: number | null;
  eventCount: number;
}

export interface GameEvent {
  EventID: number;
  EventName: string;
  EventTime: number;
  [key: string]: unknown;
}

export interface GameSummary {
  id: string;
  startedAt: string;
  endedAt: string | null;
  queueId: number | null;
  gameMode: string | null;
  champion: string | null;
  result: string | null;
  kills: number | null;
  deaths: number | null;
  assists: number | null;
  highlightCount: number;
  clipCount: number;
  hasVideo: boolean;
  /** Size of the full recording on this PC (0 without one). */
  videoBytes: number;
  favorite: boolean;
  videoRemoved: boolean;
  cloudVideo: boolean;
  cloudClips: number;
  /** Game notes and marker texts. */
  notes: string;
  markerCount: number;
  /** Both teams' champions, in lane order (top → support). */
  teams: Teams | null;
  /** TOP | JUNGLE | MIDDLE | BOTTOM | UTILITY */
  position: string | null;
  /** Ranked standing after the game ("Gold II") and LP won or lost. */
  rank: string | null;
  lpChange: number | null;
  /** Minions and monsters killed. */
  cs: number | null;
  /** Enemy champion in the same role. */
  opponent: string | null;
}

export type MomentKind = "kill" | "multikill" | "death" | "assist" | "objective";

export interface Moment {
  kind: MomentKind;
  gameTime: number;
  videoTime: number;
  label: string;
  /** kill | multikill | death | assist | dragon | baron | herald | voidgrub | atakhan | turret | inhibitor */
  icon: string;
  /** Other champion involved (victim or killer), when it was a player. */
  champion: string | null;
  /** Champions that helped the killer (deaths only). */
  helpers?: string[];
  /** solo | shutdown | firstBlood | stolen */
  tags?: string[];
}

export interface Highlight {
  start: number;
  end: number;
  label: string;
  moments: Moment[];
  /** How clip-worthy the segment is. */
  score: number;
  /** teamfight | ace | solo | shutdown | firstBlood | stolen */
  tags: string[];
  /** Suggested as one of the game's best moments. */
  best: boolean;
}

export const TAG_LABEL: Record<string, string> = {
  teamfight: "Teamfight",
  ace: "Ace",
  solo: "Solo kill",
  shutdown: "Shutdown",
  firstBlood: "First blood",
  stolen: "Steal",
};

/** Raw LCU/Live Client JSON is loosely typed; read it defensively. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

export type ClipKind = "auto" | "manual" | "hotkey";
/** Which recorded sources go into an exported clip. */
export interface AudioChoice {
  game: boolean;
  mic: boolean;
  discord: boolean;
}

/** Discord upload limits in MB (free, Nitro Basic, Nitro). */
export const DISCORD_LIMITS: { mb: number; label: string }[] = [
  { mb: 10, label: "Discord (10 MB)" },
  { mb: 50, label: "Nitro Basic (50 MB)" },
  { mb: 500, label: "Nitro (500 MB)" },
];

export interface Clip {
  file: string;
  label: string;
  kind: ClipKind;
  start: number;
  end: number;
  createdAt: string;
}

export interface BuildEntry {
  itemId: number;
  name: string;
  /** In-game clock when bought. */
  gameTime: number;
  /** Consumables and trinkets. */
  minor: boolean;
  count: number;
  soldAt: number | null;
}

export interface GameRecord {
  id: string;
  startedAt: string;
  endedAt: string | null;
  queueId: number | null;
  gameMode: string | null;
  player: string | null;
  champion: string | null;
  result: string | null;
  videoFile: string | null;
  gameTimeOffset: number | null;
  /** Loading screen cut and index moved to the front. */
  videoFinalized?: boolean;
  startsInGame?: boolean;
  events: GameEvent[];
  liveSnapshot: Json | null;
  eogStats: Json | null;
  clips: Clip[];
  build: BuildEntry[];
  uploaded: UploadedFile[];
  favorite: boolean;
  videoRemoved: boolean;
  notes?: string;
  markers?: Marker[];
  /** Re-encoded smaller by the storage settings. */
  videoShrunk?: boolean;
  /** Downloaded back from the cloud at (ISO); kept out of storage cleanup for a week. */
  downloadedAt?: string | null;
  /** Client version, e.g. "16.23.841.8428". */
  gameVersion?: string | null;
}

/** Both teams' champions, in lane order (top → support). */
export interface Teams {
  ally: string[];
  enemy: string[];
}

/** A note at a moment of the recording. */
export interface Marker {
  /** Video seconds. */
  time: number;
  text: string;
}

export const saveNotes = (id: string, notes: string, markers: Marker[]) =>
  invoke<void>("save_notes", { id, notes, markers });

export interface GameDetail {
  record: GameRecord;
  highlights: Highlight[];
  videoPath: string | null;
  clipsDir: string;
  /** Separate audio tracks in the recording: "game", "mic", "discord". */
  audioTracks: string[];
  /** Clip files only in the cloud (not on this PC). */
  missingClips: string[];
  /** The same numbers as on the stats page. */
  stats: GameStats;
  teams: Teams | null;
  /** "+18 LP · Gold II" for ranked games once the client counted them. */
  rankLine: string | null;
  /** Size of the full recording on this PC (0 without one). */
  videoBytes: number;
}

export interface GameStats {
  id: string;
  startedAt: string;
  queueId: number | null;
  gameMode: string | null;
  champion: string | null;
  result: string | null;
  kills: number | null;
  deaths: number | null;
  assists: number | null;
  cs: number | null;
  /** Seconds. */
  duration: number | null;
  damage: number | null;
  gold: number | null;
  vision: number | null;
  /** From the end-of-game stats only. */
  wardsPlaced: number | null;
  wardsKilled: number | null;
  controlWards: number | null;
  /** Final inventory item ids (no consumables or trinket). */
  items: number[];
  /** TOP | JUNGLE | MIDDLE | BOTTOM | UTILITY */
  position: string | null;
  /** Enemy champion in the same role. */
  opponent: string | null;
  rankBefore: RankEntry[] | null;
  rankAfter: RankEntry[] | null;
  /** Enemy champion that got the kill, once per death (turrets etc. left out). */
  killedBy: string[];
  /** Every champion on the enemy team. */
  enemies: string[];
  /** "16.23" once known (read from the client's match history). */
  patch?: string | null;
  /** Other players on your team (Riot ID). */
  allies?: { name: string; champion: string | null }[];
}

export interface RankEntry {
  /** RANKED_SOLO_5x5, RANKED_FLEX_SR, ... */
  queueType: string;
  tier: string;
  /** I–IV; empty for Master and above. */
  division: string;
  lp: number;
  wins: number;
  losses: number;
}

export const POSITIONS: Record<string, string> = {
  TOP: "Top",
  JUNGLE: "Jungle",
  MIDDLE: "Mid",
  BOTTOM: "Bot",
  UTILITY: "Support",
};

const TIERS = ["IRON", "BRONZE", "SILVER", "GOLD", "PLATINUM", "EMERALD", "DIAMOND", "MASTER", "GRANDMASTER", "CHALLENGER"];
const APEX = TIERS.indexOf("MASTER");

/** One number for a rank: 100 per division, LP on top. Master and above share one ladder. */
export function rankScore(r: RankEntry): number {
  const tier = TIERS.indexOf(r.tier.toUpperCase());
  if (tier < 0) return NaN;
  if (tier >= APEX) return APEX * 400 + r.lp;
  const div = { IV: 0, III: 1, II: 2, I: 3 }[r.division] ?? 0;
  return tier * 400 + div * 100 + r.lp;
}

/** Tier name at a score (for axis labels). */
export function tierAt(score: number): string {
  const t = Math.min(APEX, Math.floor(score / 400));
  const name = TIERS[Math.max(0, t)];
  return name.charAt(0) + name.slice(1).toLowerCase();
}

/** Axis label for a division boundary: "Gold II", or "Master +200" above the divisions. */
export function divisionAt(score: number): string {
  const tier = Math.floor(score / 400);
  if (tier >= APEX) return score === APEX * 400 ? "Master" : `+${score - APEX * 400} LP`;
  const div = ["IV", "III", "II", "I"][Math.floor((score % 400) / 100)];
  return `${tierAt(score)} ${div}`;
}

export const rankName = (r: RankEntry) => {
  const tier = r.tier.charAt(0) + r.tier.slice(1).toLowerCase();
  return `${tier}${r.division ? ` ${r.division}` : ""} · ${r.lp} LP`;
};

export const RANK_QUEUES: Record<string, string> = {
  RANKED_SOLO_5x5: "Solo/Duo",
  RANKED_FLEX_SR: "Flex",
};
export const rankQueueName = (q: string) =>
  RANK_QUEUES[q] ?? q.replace(/^RANKED_/, "").replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());

export type CloudProvider = "none" | "nextcloud" | "s3";

export interface CloudSettings {
  provider: CloudProvider;
  nextcloud: { url: string; username: string; folder: string };
  s3: {
    endpoint: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    prefix: string;
    pathStyle: boolean;
  };
  autoUploadClips: boolean;
  autoUploadRecordings: boolean;
  pauseWhilePlaying: boolean;
  /** Mbit/s; 0 = unlimited. */
  maxUploadMbps: number;
  /** Mbit/s; 0 = unlimited. */
  maxDownloadMbps?: number;
}

export type UploadState = "queued" | "uploading" | "paused" | "done" | "failed" | "stopped";

export type Direction = "upload" | "download";

/** One upload or download ("uploading" = transferring, either way). */
export interface UploadStatus {
  direction: Direction;
  game: string;
  /** Relative to the game folder: video.mp4, game.json, clips/<file>. */
  path: string;
  state: UploadState;
  sent: number;
  total: number;
  error: string | null;
  /** Why a paused upload waits. */
  hold: "user" | "game" | null;
  /** A failed transfer is tried again on its own at this time (ISO). */
  retryAt?: string | null;
}

export interface QueueView {
  paused: boolean;
  limitMbps: number;
  /** Running first, then queued in order, then recent history. */
  items: UploadStatus[];
}

export interface UploadedFile {
  path: string;
  provider: CloudProvider;
  uploadedAt: string;
}

/** Age limits for recordings by kind of game (mode key → days; 0 or missing keeps them). */
export interface CleanupRules {
  days: Partial<Record<string, number>>;
  /** Keep games with clips, markers or notes. */
  keepMarked: boolean;
}

export interface Settings {
  recordingsDir: string;
  video: { width: number; height: number; fps: number; bitrateKbps: number; skipLoadingScreen: boolean };
  audio: { recordMic: boolean; recordDiscord: boolean; micDevice?: string; trackNames?: Record<string, string> };
  modes: {
    ranked: boolean;
    normal: boolean;
    aram: boolean;
    arena: boolean;
    coop: boolean;
    practice: boolean;
    custom: boolean;
    other: boolean;
  };
  storage: { maxRecordingsGb: number; shrinkAfterDays?: number; cleanup?: CleanupRules };
  hotkey: { enabled: boolean; shortcut: string; seconds: number; markerShortcut?: string; sound?: boolean };
  notifications: boolean;
  /** Problems (recording failed, low disk, missing video), shown even with notifications off. */
  warnings?: boolean;
  launchAtStartup: boolean;
  /** Look for updates at start and every few hours. */
  autoUpdateCheck: boolean;
  /** Default filters of the Library and Stats tabs. */
  viewDefaults?: ViewDefaults;
  cloud: CloudSettings;
}

export interface StorageUsage {
  recordingsBytes: number;
  clipsBytes: number;
  recordingCount: number;
  gameCount: number;
  capBytes: number | null;
  freeBytes: number | null;
}

export interface AudioDevice {
  id: string;
  name: string;
  /** The current Windows default recording device. */
  isDefault: boolean;
}
export const audioInputDevices = () => invoke<AudioDevice[]>("audio_input_devices");

/** Version found by the background update check, if any. */
export const pendingUpdate = () => invoke<string | null>("pending_update");

export interface ReleaseChange {
  title: string;
  details: string[];
}
export interface ReleaseInfo {
  version: string;
  date: string;
  changes: ReleaseChange[];
}
export interface ReleaseNotes {
  version: string;
  date: string;
  /** Markdown. */
  notes: string;
}
/** Published release notes, newest first (from GitHub). */
export const releaseNotes = () => invoke<ReleaseNotes[]>("release_notes");

/** Recent releases with their commits, newest first (from GitHub). */
export const changelog = () => invoke<ReleaseInfo[]>("changelog");

/** -1 / 0 / 1 for dotted version numbers ("0.1.10" > "0.1.9"). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}
export const onUpdateAvailable = (cb: (version: string) => void): Promise<UnlistenFn> =>
  listen<string>("hazuki://update-available", (e) => cb(e.payload));

/** Filters a tab opens with; missing values mean "all". */
export interface ViewDefaults {
  library?: { queue?: string; role?: string; result?: string; date?: string; favoritesOnly?: boolean };
  stats?: { period?: string; mode?: string; queue?: string; role?: string; group?: string; metric?: string };
}

/** The saved default filters (empty if they can't be read). */
export const getViewDefaults = (): Promise<ViewDefaults> =>
  invoke<Settings>("get_settings")
    .then((s) => s.viewDefaults ?? {})
    .catch(() => ({}));

export const getSettings = () => invoke<Settings>("get_settings");
/** Write the current settings to a .json file (cloud secrets are not included). */
export const exportSettings = (path: string) => invoke<void>("export_settings", { path });
/** Read settings from an exported file, without applying them. */
export const readSettingsFile = (path: string) => invoke<Settings>("read_settings_file", { path });
export const saveSettings = (settings: Settings) => invoke<Settings>("save_settings", { settings });
export const storageUsage = () => invoke<StorageUsage>("storage_usage");
export const setFavorite = (id: string, favorite: boolean) =>
  invoke<void>("set_favorite", { id, favorite });
export const deleteRecording = (id: string) => invoke<void>("delete_recording", { id });
export const deleteGame = (id: string) => invoke<void>("delete_game", { id });

export const uploadRecording = (id: string) => invoke<void>("upload_recording", { id });
export const uploadClip = (id: string, file: string) => invoke<void>("upload_clip", { id, file });
export const uploadStatuses = () => invoke<UploadStatus[]>("upload_statuses");
export const uploadQueue = () => invoke<QueueView>("upload_queue");
export const uploadStop = (game: string, path: string) => invoke<void>("upload_stop", { game, path });
export const uploadRetry = (game: string, path: string) => invoke<void>("upload_retry", { game, path });
export const setUploadsPaused = (paused: boolean) => invoke<void>("uploads_set_paused", { paused });
export const clearFinishedUploads = () => invoke<void>("uploads_clear_finished");
/** Paths relative to the game folder; empty = the game's whole cloud folder. */
export const deleteCloud = (id: string, paths: string[]) => invoke<void>("delete_cloud", { id, paths });
/** Queue a download of a backed-up file (`video.mp4`, `clips/<file>`) back to this PC. */
export const downloadCloud = (id: string, path: string) => invoke<void>("download_cloud", { id, path });

/** The same queue controls for either direction. */
export const transfers = {
  upload: {
    statuses: uploadStatuses,
    queue: uploadQueue,
    stop: uploadStop,
    retry: uploadRetry,
    setPaused: setUploadsPaused,
    clearFinished: clearFinishedUploads,
    retryFailed: () => invoke<number>("uploads_retry_failed"),
    event: "hazuki://upload",
  },
  download: {
    statuses: () => invoke<UploadStatus[]>("download_statuses"),
    queue: () => invoke<QueueView>("download_queue"),
    stop: (game: string, path: string) => invoke<void>("download_stop", { game, path }),
    retry: downloadCloud,
    setPaused: (paused: boolean) => invoke<void>("downloads_set_paused", { paused }),
    clearFinished: () => invoke<void>("downloads_clear_finished"),
    retryFailed: () => invoke<number>("downloads_retry_failed"),
    event: "hazuki://download",
  },
} as const;

/** Payload is null for bulk changes (e.g. history cleared). */
export const onTransfer = (direction: Direction, cb: (s: UploadStatus | null) => void): Promise<UnlistenFn> =>
  listen<UploadStatus | null>(transfers[direction].event, (e) => cb(e.payload));
export const setCloudSecret = (provider: CloudProvider, secret: string) =>
  invoke<void>("set_cloud_secret", { provider, secret });
export const hasCloudSecret = (provider: CloudProvider) => invoke<boolean>("has_cloud_secret", { provider });
export const testCloud = (cloud: CloudSettings) => invoke<string>("test_cloud", { cloud });

export const getStatus = () => invoke<Status>("get_status");
export const listGames = () => invoke<GameSummary[]>("list_games");
export interface ClipGroup {
  game: GameSummary;
  clipsDir: string;
  clips: Clip[];
  /** Clip files backed up to the cloud. */
  uploaded: string[];
  /** Clip files only in the cloud. */
  missing: string[];
}
/** Every game with clips, newest game first. */
export const listClips = () => invoke<ClipGroup[]>("list_clips");

export interface Montage {
  file: string;
  path: string;
  title: string;
  bytes: number;
  createdAt: string;
}
export const listMontages = () => invoke<Montage[]>("list_montages");
/** Join clips, in this order, into a new montage video. */
export const makeMontage = (parts: { id: string; file: string }[], title: string, fade: boolean) =>
  invoke<Montage>("make_montage", { parts, title, fade });
export const deleteMontage = (file: string) => invoke<void>("delete_montage", { file });
export const montageAction = (file: string, action: "open" | "reveal" | "copy") =>
  invoke<void>("montage_action", { file, action });
export const getGame = (id: string) => invoke<GameDetail>("get_game", { id });
export const recordingsRoot = () => invoke<string>("recordings_root");
/** Local video server (much faster than the asset protocol in WebView2). */
let mediaBase: string | null = null;
export const initMedia = () =>
  invoke<string>("media_base")
    .then((base) => {
      mediaBase = base || null;
    })
    .catch(() => {});
const mediaUrl = (path: string) => (mediaBase ? mediaBase + encodeURIComponent(path) : convertFileSrc(path));
/** `version` changes when the file is rewritten, so the player doesn't mix old and new bytes. */
export const videoSrc = (path: string, version?: string | number | boolean) =>
  mediaUrl(path) + (version != null && mediaBase ? `?v=${encodeURIComponent(String(version))}` : "");
export const clipSrc = (clipsDir: string, file: string) => mediaUrl(`${clipsDir}/${file}`);
/** URL of any file inside the recordings folder. */
export const fileSrc = (path: string) => mediaUrl(path);
/** Preview image path of a clip; null when none can be made. */
export const thumbnail = (id: string, clip: string) => invoke<string | null>("thumbnail", { id, clip });

/** Audio-only copy of one recording track (0 = all sound), for the player's track switch. */
export const audioTrack = (id: string, track: number) =>
  invoke<string>("audio_track", { id, track }).then((path) => mediaUrl(path));

/** Default names of the audio tracks; `all` is the combined track. */
export const TRACK_DEFAULTS: Record<string, string> = {
  all: "All sound",
  game: "Game",
  mic: "Microphone",
  discord: "Discord",
};
export const trackName = (key: string, names?: Record<string, string>) =>
  names?.[key]?.trim() || TRACK_DEFAULTS[key] || key;

export const generateClips = (id: string) => invoke<Clip[]>("generate_clips", { id });
export const exportClip = (args: {
  id: string;
  start: number;
  end: number;
  audio: AudioChoice;
  /** Keep the file under this many MB (null = full quality). */
  maxMb: number | null;
  label: string;
}) => invoke<Clip>("export_clip", args);
/** Make a size-limited copy for Discord and put it on the clipboard. Returns its path. */
export const shareClip = (id: string, file: string, maxMb: number) =>
  invoke<string>("share_clip", { id, file, maxMb });
/** Save part of a clip (seconds into the clip) as a new clip. */
export const trimClip = (id: string, file: string, start: number, end: number, label?: string) =>
  invoke<Clip>("trim_clip", { id, file, start, end, label: label?.trim() || null });
/** Give a clip another name (the file keeps its name). */
export const renameClip = (id: string, file: string, label: string) => invoke<Clip>("rename_clip", { id, file, label });
/** Longest clip name (matches the backend). */
export const MAX_CLIP_LABEL = 60;
/** Make a GIF of part of a clip and put it on the clipboard. Returns its size in bytes. */
export const gifClip = (id: string, file: string, start: number, end: number, height: number) =>
  invoke<number>("gif_clip", { id, file, start, end, height });
/** Longest GIF, in seconds (matches the backend). */
export const GIF_MAX_SECONDS = 15;
export const copyClip = (id: string, file: string) => invoke<void>("copy_clip", { id, file });
export const gameStats = () => invoke<GameStats[]>("game_stats");
/** Save a PNG to Pictures\Hazuki (and show it); returns the path. */
export const saveImage = (name: string, bytes: number[]) => invoke<string>("save_image", { name, bytes });
export const openLogFolder = () => invoke<void>("open_log_folder");
/** Writes a report file, reveals it and opens a GitHub issue. Returns the file path. */
export const reportProblem = () => invoke<string>("report_problem");
export const deleteClip = (id: string, file: string) => invoke<void>("delete_clip", { id, file });
export const openClip = (id: string, file: string) => invoke<void>("open_clip", { id, file });
export const revealClip = (id: string, file = "") => invoke<void>("reveal_clip", { id, file });

export const onStatus = (cb: (s: Status) => void): Promise<UnlistenFn> =>
  listen<Status>("hazuki://status", (e) => cb(e.payload));
export const onGameEvent = (cb: (e: GameEvent) => void): Promise<UnlistenFn> =>
  listen<GameEvent>("hazuki://game-event", (e) => cb(e.payload));
export const onClipsReady = (cb: (id: string) => void): Promise<UnlistenFn> =>
  listen<string>("hazuki://clips-ready", (e) => cb(e.payload));
export const onStorageChanged = (cb: () => void): Promise<UnlistenFn> =>
  listen("hazuki://storage-changed", () => cb());
export const onGameSaved = (cb: (id: string) => void): Promise<UnlistenFn> =>
  listen<string>("hazuki://game-saved", (e) => cb(e.payload));

/** Common queue ids → readable names. */
export const QUEUES: Record<number, string> = {
  400: "Normal Draft",
  420: "Ranked Solo/Duo",
  430: "Normal Blind",
  440: "Ranked Flex",
  450: "ARAM",
  490: "Quickplay",
  700: "Clash",
  710: "Ranked 5v5",
  830: "Co-op vs AI",
  840: "Co-op vs AI",
  850: "Co-op vs AI",
  900: "ARURF",
  1700: "Arena",
  1900: "URF",
  2400: "ARAM Mayhem",
  3140: "Practice Tool",
};

export const queueName = (id: number | null) =>
  id == null ? "Unknown" : (QUEUES[id] ?? `Queue ${id}`);

/** Live Client / LCU game modes → readable names. */
export const MODES: Record<string, string> = {
  CLASSIC: "Summoner's Rift",
  ARAM: "ARAM",
  CHERRY: "Arena",
  URF: "URF",
  ARURF: "ARURF",
  ONEFORALL: "One for All",
  NEXUSBLITZ: "Nexus Blitz",
  ULTBOOK: "Ultimate Spellbook",
  STRAWBERRY: "Swarm",
  SWIFTPLAY: "Swiftplay",
  PRACTICETOOL: "Practice Tool",
  TUTORIAL: "Tutorial",
};

export const modeName = (mode: string | null) =>
  !mode ? "Unknown" : (MODES[mode] ?? mode.charAt(0) + mode.slice(1).toLowerCase());

export const formatTime = (seconds: number) => {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
};

export const formatDuration = (from: string, to: string | null) =>
  to ? formatTime((Date.parse(to) - Date.parse(from)) / 1000) : "—";

export const formatBytes = (bytes: number) => {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
};
