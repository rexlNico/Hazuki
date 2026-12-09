import { useEffect, useRef, useState } from "react";
import { MAX_CLIP_LABEL } from "../api";

/**
 * Inline field for renaming a clip. Enter or leaving the field saves,
 * Esc cancels. An empty or unchanged name just closes it.
 */
export default function ClipName({
  label,
  onSave,
  onClose,
}: {
  label: string;
  onSave: (label: string) => Promise<void>;
  onClose: () => void;
}) {
  const [value, setValue] = useState(label);
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  // Enter and the blur that follows must not save twice.
  const done = useRef(false);

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  const finish = async (save: boolean) => {
    if (done.current) return;
    done.current = true;
    const name = value.trim();
    if (!save || !name || name === label) {
      onClose();
      return;
    }
    setSaving(true);
    try {
      await onSave(name);
    } finally {
      onClose();
    }
  };

  return (
    <input
      ref={input}
      className="input clip-name-input"
      value={value}
      maxLength={MAX_CLIP_LABEL}
      disabled={saving}
      aria-label="Clip name"
      onChange={(e) => setValue(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        // Keep player shortcuts (space, letters) out of the way while typing.
        e.stopPropagation();
        if (e.key === "Enter") finish(true);
        else if (e.key === "Escape") finish(false);
      }}
      onBlur={() => finish(true)}
    />
  );
}
