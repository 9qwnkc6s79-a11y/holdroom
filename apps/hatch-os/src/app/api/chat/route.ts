import { consumeDailyMessage, saveRecord } from "@/lib/beta-store";
import { runChatTurn } from "@/lib/chat";
import { liveRunpodReady, startLiveTurn } from "@/lib/chat-live";
import { demoModeEnabled } from "@/lib/demo";
import { loadEthics } from "@/lib/ethics";
import { harnessHandles, startHarnessTurn } from "@/lib/harness/live";
import { maybeProposeRoutine } from "@/lib/routines/chat-turn";
import { migrateWorkspaceId } from "@/lib/departments";
import { requireSession } from "@/lib/session-auth";

export const dynamic = "force-dynamic";
// Each request only submits or checks a RunPod job. The browser polls, so a
// cold start can outlast this limit without the function sitting on it.
export const maxDuration = 60;

export async function POST(req: Request) {
  const auth = requireSession(req);
  if (auth.error) return auth.error;
  const body = (await req.json().catch(() => null)) as {
    roomId?: string;
    departmentId?: string;
    threadId?: string;
    query?: string;
    context?: string;
    accessibleDepartments?: string[];
    enterprise?: boolean;
    attachments?: { fileId: string; name: string; kind: "PDF" | "Office" | "Markdown" | "Image"; text?: string; note?: string; image?: string }[];
    agent?: boolean;
    agentId?: string;
    actor?: string;
    failFast?: boolean;
    approvals?: "wait" | "immediate";
    defaultDepartmentId?: string;
    replyTo?: { text: string };
    testerCode?: string;
  } | null;

  const query = (body?.query || "").trim();
  if (!query) {
    return Response.json({ error: "Ask a question." }, { status: 400 });
  }

  const testerCode = auth.session.scope;
  const accessibleDepartments = auth.session.departments.map(migrateWorkspaceId);
  const requestedDefault = body?.defaultDepartmentId ? migrateWorkspaceId(body.defaultDepartmentId) : undefined;
  const defaultDepartmentId = requestedDefault && accessibleDepartments.includes(requestedDefault) ? requestedDefault : auth.session.homeDepartment;
  const ethics = await loadEthics(testerCode, body?.agentId);
  const ethicsHeaders = {
    "x-hatch-model": ethics.model,
    "x-hatch-temperature": String(ethics.temperature),
    "Cache-Control": "no-store",
  };
  const slot = await consumeDailyMessage(testerCode);
  if (!slot.ok) {
    return Response.json({
      phase: "done",
      error: true,
      text: `This code has sent ${slot.used} messages today. The daily cap is ${slot.cap}. Try again tomorrow.`,
    });
  }
  void saveRecord(`events/${new Date().toISOString().slice(0, 10)}`, `${Date.now()}-msg`, {
    kind: "message",
    code: testerCode,
    at: new Date().toISOString(),
  }).catch(() => undefined);

  // "every weekday 7am brief me…", "remind me…", "tell me when Robert replies":
  // answer with a routine card (Save / Edit / Cancel). Rule-based, no model call.
  const routine = await maybeProposeRoutine({
    scope: testerCode,
    query,
    threadId: body?.threadId,
    agentId: body?.agentId,
    departmentId: body?.departmentId || body?.roomId,
    replyTo: body?.replyTo,
    hasAttachments: Boolean(body?.attachments?.length),
  }).catch(() => null);
  if (routine) return Response.json(routine, { headers: ethicsHeaders });

  if (process.env.HATCH_ROUTE_REPLAY === "1" || (!demoModeEnabled() && !auth.session.appReview && liveRunpodReady())) {
    try {
      if (harnessHandles({ attachments: body?.attachments })) {
        const result = await startHarnessTurn({
          query,
          profile: req.headers.get("x-hatch-qa-profile") || undefined,
          departmentId: body?.departmentId,
          roomId: body?.roomId,
          threadId: body?.threadId,
          attachments: body?.attachments,
          agent: body?.agent,
          agentId: body?.agentId,
          actor: auth.session.label || auth.session.role,
          replyTo: body?.replyTo,
          testerCode,
          startedAt: Date.now(),
        });
        return Response.json(result, { headers: ethicsHeaders });
      }
      const result = await startLiveTurn({
        query,
        context: body?.context,
        departmentId: body?.departmentId,
        roomId: body?.roomId,
        threadId: body?.threadId,
        accessibleDepartments,
        enterprise: auth.session.enterprise,
        attachments: body?.attachments,
        agent: body?.agent,
        agentId: body?.agentId,
        actor: auth.session.label || auth.session.role,
        defaultDepartmentId,
        replyTo: body?.replyTo,
        testerCode,
        startedAt: Date.now(),
      });
      return Response.json(result, { headers: ethicsHeaders });
    } catch (err) {
      const message = err instanceof Error ? err.message : "The firm model could not be reached.";
      return Response.json({
        phase: "done",
        error: true,
        modelOffline: true,
        text: `The model is offline. ${message} Nothing was sent to an outside AI lab.`,
      }, { headers: ethicsHeaders });
    }
  }

  const encoder = new TextEncoder();
  const headers = {
    "Content-Type": "text/event-stream; charset=utf-8",
    ...ethicsHeaders,
  };

  const stream = new ReadableStream({
    async start(controller) {
      let threadId = body?.threadId || "";
      try {
        const result = await runChatTurn(
          {
            query,
            context: body?.context,
            departmentId: body?.departmentId,
            roomId: body?.roomId,
            threadId: body?.threadId,
            accessibleDepartments,
            enterprise: auth.session.enterprise,
            attachments: body?.attachments,
            agent: body?.agent,
            agentId: body?.agentId,
            actor: auth.session.label || auth.session.role,
            failFast: body?.failFast !== false,
            approvals: "wait",
            defaultDepartmentId,
            replyTo: body?.replyTo,
            testerCode,
            sampleMode: Boolean(auth.session.appReview),
          },
          {
            onStart: (info) => {
              threadId = info.threadId;
            },
            onDelta: (delta) => {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ delta, threadId })}\n\n`));
            },
          },
        );
        threadId = result.threadId;
        if (result.error && result.text) {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ error: true, delta: result.text, threadId })}\n\n`),
          );
        }
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              done: true,
              text: result.text,
              sources: result.sources,
              tools: result.tools,
              threadId: result.threadId,
              title: result.title,
              messageId: result.messageId,
              approval: result.pendingApproval,
              demo: result.demo || undefined,
              modelOffline: result.modelOffline || undefined,
              error: result.error || undefined,
            })}\n\n`,
          ),
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : "LLM failed";
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ error: true, delta: msg, threadId })}\n\n`),
        );
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ done: true, sources: [], tools: [], threadId, error: true })}\n\n`,
          ),
        );
      }
      controller.close();
    },
  });

  return new Response(stream, { headers });
}
