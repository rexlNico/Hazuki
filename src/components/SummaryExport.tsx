import { useEffect, useState } from "react";
import { Copy, Download, Image as ImageIcon, X } from "lucide-react";
import { saveImage, type GameDetail } from "../api";
import { renderSummary, summaryName } from "../summaryImage";

/** "Share" button on the game page: preview the summary card, then copy or save it. */
export default function SummaryExport({ detail }: { detail: GameDetail }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="icon-btn" title="Summary image to post (Discord, …)" aria-label="Summary image" onClick={() => setOpen(true)}>
        <ImageIcon size={16} />
      </button>
      {open && <SummaryDialog detail={detail} onClose={() => setOpen(false)} />}
    </>
  );
}

function SummaryDialog({ detail, onClose }: { detail: GameDetail; onClose: () => void }) {
  const [blob, setBlob] = useState<Blob | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let objectUrl: string | null = null;
    renderSummary(detail)
      .then((b) => {
        setBlob(b);
        objectUrl = URL.createObjectURL(b);
        setUrl(objectUrl);
      })
      .catch((e) => setError(String(e)));
    return () => {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [detail]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);

  const copy = async () => {
    if (!blob) return;
    setError(null);
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      setNotice("Copied — paste it into Discord with Ctrl+V.");
    } catch (e) {
      setError(`Couldn't copy the image: ${e}`);
    }
  };

  const save = async () => {
    if (!blob) return;
    setError(null);
    try {
      const path = await saveImage(summaryName(detail), [...new Uint8Array(await blob.arrayBuffer())]);
      setNotice(`Saved to ${path}`);
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal summary-dialog" role="dialog" aria-modal="true" aria-labelledby="summary-title">
        <div className="modal-head">
          <h2 id="summary-title">Summary image</h2>
          <button className="icon-btn" title="Close" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">
          {url ? (
            <img className="summary-preview" src={url} alt="Game summary" />
          ) : error ? null : (
            <p className="muted small">Drawing…</p>
          )}
          {notice && <p className="ok-text small">{notice}</p>}
          {error && <p className="error small">{error}</p>}
        </div>
        <div className="modal-foot">
          <button className="btn ghost" onClick={save} disabled={!blob}>
            <Download size={15} /> Save as PNG
          </button>
          <button className="btn" onClick={copy} disabled={!blob}>
            <Copy size={15} /> Copy image
          </button>
        </div>
      </div>
    </div>
  );
}
