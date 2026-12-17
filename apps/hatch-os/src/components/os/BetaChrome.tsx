"use client";

import { FormEvent, useEffect, useRef, useState } from "react";
import { useHatch } from "@/components/AppProvider";
import { IconX } from "@/components/os/Icons";
import { APP_VERSION } from "@/lib/version";

export function BetaChrome() {
  const { session } = useHatch();
  const [banner, setBanner] = useState(false);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [shot, setShot] = useState("");
  const [shotError, setShotError] = useState("");
  const [readingShot, setReadingShot] = useState(false);
  const shotSelection = useRef(0);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const sentSession = useRef("");
  const bannerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setBanner(localStorage.getItem("hatch-beta-ack") !== "1");
    const code = session?.inviteCode || "";
    if (code && sentSession.current !== code) {
      sentSession.current = code;
      void fetch("/api/telemetry", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "session", code }),
      }).catch(() => undefined);
    }
    const openSheet = () => setOpen(true);
    window.addEventListener("hatch-feedback", openSheet);
    return () => {
      window.removeEventListener("hatch-feedback", openSheet);
    };
  }, [session?.inviteCode]);

  useEffect(() => {
    const root = document.documentElement;
    if (!banner || !bannerRef.current) {
      root.style.setProperty("--beta-banner-h", "0px");
      return;
    }
    const update = () => {
      const h = bannerRef.current ? Math.ceil(bannerRef.current.getBoundingClientRect().height) : 0;
      root.style.setProperty("--beta-banner-h", `${h}px`);
    };
    update();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    ro?.observe(bannerRef.current);
    window.addEventListener("resize", update);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", update);
      root.style.setProperty("--beta-banner-h", "0px");
    };
  }, [banner]);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy || readingShot) return;
    setBusy(true);
    setNote("");
    try {
      const res = await fetch("/api/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(12000),
        body: JSON.stringify({ text, screenshot: shot, page: window.location.pathname, ua: navigator.userAgent }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        setNote(data?.error || "Could not send that. Your note is still here.");
        return;
      }
      setText("");
      setShot("");
      setShotError("");
      ++shotSelection.current;
      setNote("Sent. Thank you.");
      window.setTimeout(() => setOpen(false), 800);
    } catch {
      setNote("Couldn’t confirm delivery. Your note is still here.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {banner ? (
        <div ref={bannerRef} className="beta-banner" role="status">
          <p>
            <span className="beta-long">Hatch beta — test hardware only; please avoid uploading confidential client files.</span>
            <span className="beta-short">Hatch beta · avoid confidential files</span>
          </p>
          <button type="button" onClick={() => { localStorage.setItem("hatch-beta-ack", "1"); setBanner(false); }}>Got it</button>
        </div>
      ) : null}
      {open ? (
        <div className="sheet feedback-sheet" role="dialog" aria-label="Send feedback">
          <header>
            <button type="button" className="round" aria-label="Close" onClick={() => setOpen(false)}><IconX /></button>
            <strong>Send feedback</strong>
            <span className="sheet-balance" aria-hidden="true" />
          </header>
          <form className="os-form" onSubmit={onSubmit}>
            <label>What happened<textarea value={text} onChange={(event) => setText(event.target.value)} required maxLength={4000} placeholder="What did you expect, and what happened?" /></label>
            <label>Screenshot (optional)
              <input type="file" accept="image/*" onChange={(event) => {
                const input = event.currentTarget;
                const file = input.files?.[0];
                const selection = ++shotSelection.current;
                setShot("");
                setShotError("");
                setReadingShot(false);
                if (!file) return;
                if (!file.type.startsWith("image/") || file.size > 500_000) {
                  input.value = "";
                  setShotError("Choose an image under 500 KB, or send the note without it.");
                  return;
                }
                const reader = new FileReader();
                setReadingShot(true);
                reader.onload = () => {
                  if (selection !== shotSelection.current) return;
                  setShot(typeof reader.result === "string" ? reader.result : "");
                  setReadingShot(false);
                };
                reader.onerror = () => {
                  if (selection !== shotSelection.current) return;
                  input.value = "";
                  setReadingShot(false);
                  setShotError("Couldn’t read the image. You can send the note without it.");
                };
                reader.readAsDataURL(file);
              }} />
            </label>
            {shotError ? <p className="os-error" role="alert">{shotError}</p> : null}
            <p className="fine">Sends with {session?.testerLabel || "your sign-in"}, this page, {APP_VERSION}, and this browser. Remove names, client details, and codes from notes and screenshots.</p>
            {note ? <p className={note.startsWith("Sent.") ? "fine" : "os-error"} role="status">{note}</p> : null}
            <button className="os-btn" type="submit" disabled={busy || readingShot || !text.trim()}>Send</button>
          </form>
        </div>
      ) : null}
    </>
  );
}
