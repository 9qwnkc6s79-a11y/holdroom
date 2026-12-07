import { requireSession } from "@/lib/session-auth";
import { transcribeWithWhisper } from "@/lib/whisper";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_BYTES = 4_000_000;

/** Records stay on the firm’s Whisper box. Nothing is forwarded to a public speech API. */
export async function POST(req: Request) {
  const auth = requireSession(req);
  if (auth.error) return auth.error;
  const form = await req.formData().catch(() => null);
  const file = form?.get("audio") || form?.get("file");
  if (!(file instanceof File) || file.size === 0) {
    return Response.json({ error: "No audio." }, { status: 400 });
  }
  if (file.size > MAX_BYTES) {
    return Response.json({ error: "That recording is too long. Try a shorter clip." }, { status: 413 });
  }
  const result = await transcribeWithWhisper(file, file.name || "dictation.wav");
  if (!result.ok) return Response.json({ error: result.error }, { status: result.status });
  return Response.json({ text: result.text, stub: false });
}
