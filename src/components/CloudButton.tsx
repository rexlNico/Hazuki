import { useState } from "react";
import { CloudAlert, CloudCheck, CloudUpload, LoaderCircle, Pause } from "lucide-react";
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
  label?: string;
}) {
  const { status, uploaded, onUpload, label } = props;
  const [error, setError] = useState<string | null>(null);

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
      <span className="cloud-btn busy" title="Paused while a game is being recorded">
        <Pause size={15} />
        {label !== undefined && <span>Paused</span>}
      </span>
    );
  }
  if (uploaded || state === "done") {
    return (
      <span className="cloud-btn done" title="Backed up to the cloud">
        <CloudCheck size={15} />
        {label !== undefined && <span>In cloud</span>}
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
