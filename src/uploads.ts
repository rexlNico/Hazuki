import { useEffect, useState } from "react";
import { getSettings, onUpload, uploadQueue, uploadStatuses, type QueueView, type UploadStatus } from "./api";

const key = (game: string, path: string) => `${game}|${path}`;

/** Live status of every upload this session, keyed by `game|path`. */
export function useUploads(): Map<string, UploadStatus> {
  const [map, setMap] = useState<Map<string, UploadStatus>>(new Map());

  useEffect(() => {
    uploadStatuses()
      .then((list) => setMap(new Map(list.map((s) => [key(s.game, s.path), s]))))
      .catch(() => {});
    const unlisten = onUpload((s) => {
      if (s) setMap((m) => new Map(m).set(key(s.game, s.path), s));
      // Bulk change (history cleared, cloud copy deleted): reload everything.
      else
        uploadStatuses()
          .then((list) => setMap(new Map(list.map((x) => [key(x.game, x.path), x]))))
          .catch(() => {});
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  return map;
}

/** The full queue (running, queued, history), refreshed on every upload event. */
export function useQueue(): [QueueView | null, () => void] {
  const [view, setView] = useState<QueueView | null>(null);
  const refresh = () => {
    uploadQueue().then(setView).catch(() => {});
  };
  useEffect(() => {
    refresh();
    // Progress events arrive every ~0.5 s per upload; coalesce refetches.
    let pending: number | undefined;
    const unlisten = onUpload(() => {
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
  }, []);
  return [view, refresh];
}

/** Whether a cloud provider is configured (upload buttons are hidden otherwise). */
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
