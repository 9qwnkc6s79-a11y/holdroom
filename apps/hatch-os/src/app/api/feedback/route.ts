import { requireSession } from "@/lib/session-auth";
import { saveRecord } from "@/lib/beta-store";
import { APP_VERSION } from "@/lib/version";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const auth = requireSession(req);
  if (auth.error) return auth.error;
  const body = (await req.json().catch(() => null)) as {
    text?: string;
    screenshot?: string;
    page?: string;
    ua?: string;
  } | null;
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (!text) return Response.json({ error: "Write a note first." }, { status: 400 });
  if (text.length > 4000) return Response.json({ error: "That note is too long." }, { status: 400 });
  const shot = typeof body?.screenshot === "string" && body.screenshot.startsWith("data:image/") && body.screenshot.length < 700_000
    ? body.screenshot
    : "";
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await saveRecord("feedback", id, {
      id,
      text,
      screenshot: shot,
      page: typeof body?.page === "string" ? body.page.split(/[?#]/, 1)[0].slice(0, 200) : "",
      testerLabel: auth.session.label.slice(0, 80),
      ua: typeof body?.ua === "string" ? body.ua.slice(0, 300) : "",
      version: APP_VERSION,
      at: new Date().toISOString(),
    });
  } catch {
    return Response.json({ error: "Feedback could not be saved. Try again in a moment." }, { status: 500 });
  }
  return Response.json({ ok: true });
}
