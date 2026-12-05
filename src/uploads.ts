import { useEffect, useState } from "react";
import { getSettings, onTransfer, transfers, type Direction, type QueueView, type UploadStatus } from "./api";

const key = (game: string, path: string) => `${game}|${path}`;

/** Live status of every upload (or download) this session, keyed by `game|path`. */
export function useTransfers(direction: Direction): Map<string, UploadStatus> {
  const [map, setMap] = useState<Map<string, UploadStatus>>(new Map());

  useEffect(() => {
    const reload = () =>
      transfers[direction]
        .statuses()
        .then((list) => setMap(new Map(list.map((s) => [key(s.game, s.path), s]))))
        .catch(() => {});
    reload();
    const unlisten = onTransfer(direction, (s) => {
      if (s) setMap((m) => new Map(m).set(key(s.game, s.path), s));
      // Bulk change (history cleared, cloud copy deleted): reload everything.
      else reload();
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, [direction]);

  return map;
}

export const useUploads = () => useTransfers("upload");
export const useDownloads = () => useTransfers("download");

/** The full queue (running, queued, history), refreshed on every event. */
export function useQueue(direction: Direction): [QueueView | null, () => void] {
  const [view, setView] = useState<QueueView | null>(null);
  const refresh = () => {
    transfers[direction].queue().then(setView).catch(() => {});
  };
  useEffect(() => {
    refresh();
    // Progress events arrive every ~0.5 s per transfer; coalesce refetches.
    let pending: number | undefined;
    const unlisten = onTransfer(direction, () => {
      if (pending === undefined) {
        pending = window.setTimeout(() => {
          pending = undefined;
          refresh();
        }, 250);
      }
    });
    return () => {
      window.clearTimeout(pending);
      unlisten.then((fn) => fn());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [direction]);
  return [view, refresh];
}

/** Whether a cloud provider is configured (cloud buttons are hidden otherwise). */
export function useCloudEnabled(recheck?: unknown): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    getSettings()
      .then((s) => setEnabled(s.cloud.provider !== "none"))
      .catch(() => {});
  }, [recheck]);
  return enabled;
}

export const uploadOf = (map: Map<string, UploadStatus>, game: string, path: string) =>
  map.get(key(game, path));

export const isActive = (s: UploadStatus | undefined) =>
  !!s && (s.state === "queued" || s.state === "uploading" || s.state === "paused");

export const percent = (s: UploadStatus) => (s.total > 0 ? Math.floor((s.sent / s.total) * 100) : 0);
