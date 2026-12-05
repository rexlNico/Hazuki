import { useEffect, useRef, useState } from "react";
import { CloudAlert, CloudCheck, CloudDownload, CloudUpload, LoaderCircle, Pause, Trash2 } from "lucide-react";
import type { UploadStatus } from "../api";
import { percent } from "../uploads";

/**
 * Upload control for one file: idle → queued/uploading (%) / paused → done,
 * or failed (click to retry).
 */
export default function CloudButton(props: {
  status: UploadStatus | undefined;
  uploaded: boolean;
  onUpload: () => Promise<void>;
  /** Remove the cloud copy (asks for confirmation). */
  onDelete?: () => Promise<void>;
  /** Queue a download of the file back to this PC. */
  onDownload?: () => Promise<void>;
  /** Status of that download, if one was queued. */
  download?: UploadStatus;
  /** The file is on this PC (default true). */
  local?: boolean;
  label?: string;
}) {
  const { status, uploaded, onUpload, onDelete, onDownload, download, label, local = true } = props;
  const [error, setError] = useState<string | null>(null);
  /** Open menu's position (fixed, so scrolling lists don't clip it). */
  const [menu, setMenu] = useState<{ top: number; right: number } | null>(null);
  const wrap = useRef<HTMLSpanElement>(null);

  // Close the menu on a click elsewhere or Escape.
  useEffect(() => {
    if (!menu) return;
    const down = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setMenu(null);
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && setMenu(null);
    const close = () => setMenu(null);
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    document.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
      document.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [menu]);

  const start = () => {
    setError(null);
    onUpload().catch((e) => setError(String(e)));
  };

  const state = status?.state;
  if (state === "queued" || state === "uploading") {
    const pct = status && state === "uploading" ? percent(status) : null;
    return (
      <span className="cloud-btn busy" title={state === "queued" ? "Waiting to upload" : `Uploading ${pct}%`}>
        <LoaderCircle size={15} className="spin" />
        {label !== undefined && <span>{pct != null ? `${pct}%` : "Queued"}</span>}
      </span>
    );
  }
  if (state === "paused") {
    return (
      <span
        className="cloud-btn busy"
        title={status?.hold === "game" ? "Paused while a game is being recorded" : "Paused (resume in the Transfers tab)"}
      >
        <Pause size={15} />
        {label !== undefined && <span>Paused</span>}
      </span>
    );
  }
  if ((uploaded || state === "done") && state !== "stopped" && state !== "failed") {
    if (!onDelete && !onDownload) {
      return (
        <span className="cloud-btn done" title="Backed up to the cloud">
          <CloudCheck size={15} />
          {label !== undefined && <span>In cloud</span>}
        </span>
      );
    }
    const dl = download?.state;
    if (!local && (dl === "queued" || dl === "uploading" || dl === "paused")) {
      const pct = dl === "uploading" ? percent(download!) : null;
      const title =
        dl === "queued"
          ? "Waiting to download (see the Transfers tab)"
          : dl === "paused"
            ? download!.hold === "game"
              ? "Download paused while a game is being recorded"
              : "Download paused (resume in the Transfers tab)"
            : `Downloading ${pct}%`;
      return (
        <span className="cloud-btn busy" title={title}>
          {dl === "paused" ? <Pause size={15} /> : <LoaderCircle size={15} className="spin" />}
          {label !== undefined ? (
            <span>{dl === "uploading" ? `↓ ${pct}%` : dl === "paused" ? "Paused" : "Queued"}</span>
          ) : (
            dl === "uploading" && <span className="small num">{pct}%</span>
          )}
        </span>
      );
    }
    const run = (fn: () => Promise<void>) => {
      setMenu(null);
      setError(null);
      fn().catch((e) => setError(String(e)));
    };
    return (
      <span className="cloud-menu-wrap" ref={wrap}>
        <button
          className={`cloud-btn done ${local ? "" : "remote"} ${error || (!local && download?.state === "failed") ? "failed" : ""}`}
          title={
            error ??
            (local
              ? "Backed up to the cloud"
              : download?.state === "failed"
                ? `Download failed: ${download.error ?? "unknown error"}. Click to try again.`
                : "Only in the cloud — click to download it again")
          }
          aria-expanded={!!menu}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setMenu(menu ? null : { top: r.bottom + 4, right: window.innerWidth - r.right });
          }}
        >
          {local ? <CloudCheck size={15} /> : <CloudDownload size={15} />}
          {label !== undefined && <span>{local ? "In cloud" : "Only in cloud"}</span>}
        </button>
        {menu && (
          <span className="cloud-menu" role="menu" style={menu}>
            {onDownload && (
              <button
                role="menuitem"
                disabled={local}
                title={local ? "The file is already on this PC" : undefined}
                onClick={() => run(onDownload)}
              >
                <CloudDownload size={14} />
                {local ? "Already on this PC" : "Download to this PC"}
              </button>
            )}
            {onDelete && (
              <button
                role="menuitem"
                className="danger"
                onClick={() => {
                  const msg = local
                    ? "Delete the cloud copy? The file on this PC is kept."
                    : "Delete the cloud copy? It is the only copy, so the file will be gone for good.";
                  if (confirm(msg)) run(onDelete);
                }}
              >
                <Trash2 size={14} />
                Delete from cloud
              </button>
            )}
          </span>
        )}
      </span>
    );
  }
  const failed = state === "failed" || error;
  return (
    <button
      className={`cloud-btn ${failed ? "failed" : ""}`}
      title={failed ? `Upload failed: ${status?.error ?? error}. Click to retry.` : "Upload to the cloud"}
      onClick={start}
    >
      {failed ? <CloudAlert size={15} /> : <CloudUpload size={15} />}
      {label !== undefined && <span>{failed ? "Retry upload" : label}</span>}
    </button>
  );
}
