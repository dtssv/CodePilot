import { useEffect, useState } from "react";

const IDLE_MS = 800;

/** True while the composer textarea is focused and the user typed recently. */
export function useComposerTypingBusy(): boolean {
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-cp-composer] textarea");
    if (!textarea) return;
    let timer = 0;
    const mark = (): void => {
      setBusy(true);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setBusy(false), IDLE_MS);
    };
    textarea.addEventListener("input", mark);
    textarea.addEventListener("keydown", mark);
    return () => {
      textarea.removeEventListener("input", mark);
      textarea.removeEventListener("keydown", mark);
      window.clearTimeout(timer);
    };
  }, []);
  return busy;
}
