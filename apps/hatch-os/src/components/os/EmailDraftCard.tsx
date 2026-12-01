"use client";

import { useEffect, useState } from "react";
import { IconMail } from "@/components/os/Icons";
import type { EmailDraftCard as EmailDraftCardType } from "@/lib/types";

interface Props {
  draft: EmailDraftCardType;
  threadId: string | null;
  messageId: string;
  onUpdated: (next: EmailDraftCardType) => void;
}

export function EmailDraftCard({ draft, threadId, messageId, onUpdated }: Props) {
  const [to, setTo] = useState(draft.to || "");
  const [subject, setSubject] = useState(draft.subject || "");
  const [body, setBody] = useState(draft.body || "");
  const [busy, setBusy] = useState<"send" | "save_draft" | "discard" | null>(null);
  const [error, setError] = useState("");
  const [needsReconnect, setNeedsReconnect] = useState(false);

  useEffect(() => {
    setTo(draft.to || "");
    setSubject(draft.subject || "");
    setBody(draft.body || "");
  }, [draft.id, draft.to, draft.subject, draft.body]);

  const editable = draft.status === "draft";

  async function act(action: "send" | "save_draft" | "discard") {
    if (busy) return;
    setBusy(action);
    setError("");
    setNeedsReconnect(false);
    try {
      const res = await fetch("/api/email-draft", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId: threadId || undefined,
          messageId,
          action,
          to,
          subject,
          body,
          draft,
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        emailDraft?: EmailDraftCardType;
        error?: string;
        needsReconnect?: boolean;
      } | null;
      if (!res.ok || !data?.ok || !data.emailDraft) {
        setError(data?.error || "Could not complete that action.");
        setNeedsReconnect(Boolean(data?.needsReconnect));
        return;
      }
      onUpdated(data.emailDraft);
    } catch {
      setError("Network error while updating the draft. Your text is still here.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="email-draft-card" role="region" aria-label="Email draft">
      <div className="email-draft-head">
        <span className="mail-ic"><IconMail /></span>
        Mail
        <span className="email-draft-acct">{draft.accountEmail ? `· ${draft.accountEmail}` : "· firm mailbox"}</span>
      </div>
      <label className="email-draft-field stack" style={{ display: "block", border: 0, paddingTop: 12 }}>
        <span className="sr" style={{ position: "absolute", width: 1, height: 1, overflow: "hidden" }}>Subject</span>
        <input
          type="text"
          value={subject}
          disabled={!editable || Boolean(busy)}
          placeholder="Subject"
          onChange={(event) => setSubject(event.target.value)}
          style={{ fontSize: 17, fontWeight: 600, color: "var(--ink)" }}
        />
      </label>
      <label className="email-draft-field">
        <span>To</span>
        <input
          type="text"
          value={to}
          disabled={!editable || Boolean(busy)}
          placeholder="recipient@example.com"
          onChange={(event) => setTo(event.target.value)}
        />
      </label>
      <label className="email-draft-field stack" style={{ display: "block", border: 0 }}>
        <span className="sr" style={{ position: "absolute", width: 1, height: 1, overflow: "hidden" }}>Message</span>
        <textarea
          rows={4}
          value={body}
          disabled={!editable || Boolean(busy)}
          onChange={(event) => setBody(event.target.value)}
        />
      </label>
      {error ? (
        <p className="email-draft-error" role="alert">
          {error}
          {needsReconnect ? " Google needs to be reconnected to save or send drafts." : ""}
          {needsReconnect ? (
            <a className="email-draft-reconnect" href="/settings?tab=connect">Reconnect Google</a>
          ) : null}
        </p>
      ) : null}
      {editable ? (
        <div className="email-draft-actions">
          <span className="need">Needs your approval</span>
          <div className="btns" style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="ghost" disabled={Boolean(busy) || !body.trim()} onClick={() => void act("save_draft")}>
              {busy === "save_draft" ? "Saving…" : "Save draft"}
            </button>
            <button type="button" className="ghost" disabled={Boolean(busy)} onClick={() => void act("discard")}>
              {busy === "discard" ? "Discarding…" : "Deny"}
            </button>
            <button type="button" disabled={Boolean(busy) || !to.trim() || !body.trim()} onClick={() => void act("send")}>
              {busy === "send" ? "Sending…" : "Approve"}
            </button>
          </div>
        </div>
      ) : (
        <p className="email-draft-status">
          {draft.statusNote || (draft.status === "sent" ? "Email sent." : draft.status === "saved" ? "Saved to Gmail drafts." : "Draft discarded.")}
        </p>
      )}
    </div>
  );
}
