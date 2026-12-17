"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { FormEvent, useEffect, useState } from "react";
import { useHatch } from "@/components/AppProvider";
import { PRIVACY_URL, TERMS_URL } from "@/lib/legal-links";

export default function SignInPage() {
  const { pair, pairError, ready, session } = useHatch();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [demoMode, setDemoMode] = useState(false);

  useEffect(() => {
    void fetch("/api/status", { cache: "no-store" })
      .then((res) => res.json())
      .then((data: { demoMode?: boolean }) => setDemoMode(Boolean(data.demoMode)))
      .catch(() => setDemoMode(false));
  }, []);

  useEffect(() => {
    if (ready && session) router.replace("/chat");
  }, [ready, session, router]);

  if (!ready || session) return <p className="boot-note">Opening Hatch…</p>;

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const code = String(new FormData(event.currentTarget).get("invite") || "");
    setBusy(true);
    try {
      await pair({ invite: code, device: "This browser", method: "totp" });
    } finally {
      setBusy(false);
    }
  }

  async function onDemo() {
    setBusy(true);
    try {
      await pair({ invite: "STAFF-PREVIEW", device: "Staff preview", method: "totp" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="os-gate">
      <div className="os-gate-card">
        <h1>Hatch</h1>
        <p>Sign in with the code you were sent.</p>
        {pairError ? <p className="os-error" role="alert">{pairError}</p> : null}
        <form className="os-form" onSubmit={onSubmit}>
          <label>Your code<input name="invite" autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false} required /></label>
          <button className="os-btn" type="submit" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
        </form>
        {demoMode ? (
          <button className="demo-go" type="button" onClick={() => void onDemo()} disabled={busy}>
            Staff preview — demo mode
          </button>
        ) : null}
        <p className="os-fine">
          This beta runs on cloud test hardware. Use sample or non-confidential material. <Link href="/offline">Offline</Link>
        </p>
        <p className="os-fine">
          <a href={PRIVACY_URL} target="_blank" rel="noreferrer">Privacy Policy</a> ·{" "}
          <a href={TERMS_URL} target="_blank" rel="noreferrer">Terms of Service</a>
        </p>
      </div>
    </div>
  );
}
