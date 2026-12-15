import assert from "node:assert/strict";
import test from "node:test";
import { graphCalendarSearch, graphDriveRead, graphDriveSearch } from "./live-sources.ts";

test("OneDrive searches Graph and reads bounded plain text from the matching reference", async (t) => {
  const fetcher = t.mock.method(globalThis, "fetch", async (raw: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer fixture");
    const url = new URL(raw);
    assert.equal(url.hostname, "graph.microsoft.com");
    if (url.pathname.includes("/search(")) return Response.json({ value: [{ id: "abc", name: "notes.txt", file: {} }, { id: "folder" }] });
    if (url.pathname.endsWith("/content")) return new Response("fictional test notes");
    return Response.json({ id: "abc", name: "notes.txt", file: { mimeType: "text/plain" } });
  });
  const search = await graphDriveSearch("fixture", "notes");
  assert.deepEqual(search.hits.map((item) => item.ref), ["od:abc"]);
  assert.equal((await graphDriveRead("fixture", "abc")).text, "fictional test notes");
  assert.equal(fetcher.mock.callCount(), 3);
});

test("Outlook uses the date range, maps events and distinguishes incomplete data from an empty calendar", async (t) => {
  const mock = t.mock.method(globalThis, "fetch", async (raw: string) => {
    const url = new URL(raw);
    assert.equal(url.pathname, "/v1.0/me/calendar/calendarView");
    assert.equal(url.searchParams.get("startDateTime"),"2026-12-16T06:00:00.000Z");
    assert.equal(url.searchParams.get("endDateTime"),"2026-12-17T06:00:00.000Z");
    return Response.json({ value: [{ id: "ev", subject: "Fixture", start: { dateTime: "2026-12-16T16:00:00" } }], "@odata.nextLink": "next" });
  });
  const found = await graphCalendarSearch("fixture", "", { from: "2026-12-16", to: "2026-12-16" });
  assert.equal(found.hits[0]?.title, "Fixture");
  assert.match(found.hits[0]?.date || "", /^2026-12-16T/);
  assert.match(found.note || "", /incomplete/);
  mock.mock.mockImplementation(async () => new Response(null, { status: 401 }));
  assert.equal((await graphCalendarSearch("fixture", "")).needsReconnect, true);
});
