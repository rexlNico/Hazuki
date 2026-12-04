import { useEffect, useState } from "react";
import { getSettings, onUpload, uploadStatuses, type UploadStatus } from "./api";

const key = (game: string, path: string) => `${game}|${path}`;

/** Live status of every upload this session, keyed by `game|path`. */
export function useUploads(): Map<string, UploadStatus> {
  const [map, setMap] = useState<Map<string, UploadStatus>>(new Map());

  useEffect(() => {
    uploadStatuses()
      .then((list) => setMap(new Map(list.map((s) => [key(s.game, s.path), s]))))
      .catch(() => {});
    const unlisten = onUpload((s) =>
      setMap((m) => new Map(m).set(key(s.game, s.path), s)),
    );
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  return map;
}

/** Whether a cloud provider is configured (upload buttons are hidden otherwise). */
export function useCloudEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    getSettings()
      .then((s) => setEnabled(s.cloud.provider !== "none"))
      .catch(() => {});
  }, []);
  return enabled;
}

export const uploadOf = (map: Map<string, UploadStatus>, game: string, path: string) =>
  map.get(key(game, path));

export const isActive = (s: UploadStatus | undefined) =>
  !!s && (s.state === "queued" || s.state === "uploading" || s.state === "paused");

export const percent = (s: UploadStatus) => (s.total > 0 ? Math.floor((s.sent / s.total) * 100) : 0);
