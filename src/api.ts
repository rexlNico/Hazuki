import { invoke } from "@tauri-apps/api/core";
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
  eventCount: number;
}

export const getStatus = () => invoke<Status>("get_status");
export const listGames = () => invoke<GameSummary[]>("list_games");
export const recordingsRoot = () => invoke<string>("recordings_root");
export const testRecording = () => invoke<string>("test_recording");

export const onStatus = (cb: (s: Status) => void): Promise<UnlistenFn> =>
  listen<Status>("hazuki://status", (e) => cb(e.payload));
export const onGameEvent = (cb: (e: GameEvent) => void): Promise<UnlistenFn> =>
  listen<GameEvent>("hazuki://game-event", (e) => cb(e.payload));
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
  900: "ARURF",
  1700: "Arena",
  1900: "URF",
};

export const queueName = (id: number | null) =>
  id == null ? "Unknown" : (QUEUES[id] ?? `Queue ${id}`);

export const formatGameTime = (seconds: number) => {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
