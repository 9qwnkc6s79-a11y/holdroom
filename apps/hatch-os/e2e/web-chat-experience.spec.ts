import { expect, test } from "@playwright/test";

test("composer, live progress and citation chips reflect the actual chat state", async ({ page }) => {
  await page.route("**/sw.js", route => route.abort());
  await page.goto("/signin");
  await page.getByRole("button", { name: /Staff preview/ }).click();
  await page.waitForURL(/\/chat/);
  await page.goto("/chat?agent=general");
  const got = page.getByRole("button", { name: "Got it" });
  if (await got.isVisible().catch(() => false)) await got.click();
  const composer = page.getByRole("textbox", { name: "Message Hatch", exact: true });
  await expect(composer).toBeVisible();
  await expect(page.getByRole("button", { name: "Dictate", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await composer.fill("Synthetic budget QA fixture");
  await expect(page.getByRole("button", { name: "Dictate", exact: true })).toHaveCount(0);
  await page.route(/\/api\/chat\/?$/, route => route.fulfill({ json: { phase: "wait", state: { fixture: true }, status: "Searching sample documents" } }));
  let steps = 0;
  await page.route(/\/api\/chat\/step\/?$/, async route => {
    if (++steps === 1) return route.fulfill({ json: { phase: "wait", state: { fixture: true }, status: "Reading sample budget" } });
    return route.fulfill({ json: { phase: "done", text: "The [Sample budget](https://example.invalid/budget) is ready.", sources: [
      { file: "Sample budget", room: "Files", url: "https://example.invalid/budget", snippet: "Synthetic document." },
      { file: "Unrelated furniture receipt", room: "Files", url: "https://example.invalid/unrelated", snippet: "Synthetic receipt." },
    ] } });
  });
  await page.locator("form.composer").getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.locator(".working-bar[role=status]")).toContainText("Reading sample budget");
  const workingFold = page.locator(".working-bar[role=status]").locator('[data-fold="working"]');
  await expect(workingFold).toBeVisible();
  expect(await workingFold.evaluate(el=>getComputedStyle(el,"::before").animationName)).toBe("hatch-fold-working");
  await expect(page.locator(".bubble.agent").last()).toContainText("Sample budget");
  await expect(page.locator(".source-pills").getByRole("link", { name: /Sample budget/ })).toBeVisible();
  await expect(page.locator(".source-pills").getByRole("link", { name: /Unrelated furniture/ })).toHaveCount(0);
  await expect(page.locator('.working-bar [data-fold="working"]')).toHaveCount(0);
});

test("Stop and retry status controls are clickable in the composer", async ({page})=>{
  await page.emulateMedia({reducedMotion:"reduce"});
  await page.route("**/sw.js", route=>route.abort());
  await page.goto("/signin");
  await page.getByRole("button",{name:/Staff preview/}).click();
  await page.waitForURL(/\/chat/);
  await page.goto("/chat?agent=general");
  const got=page.getByRole("button",{name:"Got it"});
  if(await got.isVisible().catch(()=>false))await got.click();
  const composer=page.getByRole("textbox",{name:"Message Hatch",exact:true});
  await expect(composer).toBeVisible();
  const state={fixture:true,job:{id:"fixture-job"}};
  await page.route(/\/api\/chat\/?$/,route=>route.fulfill({json:{phase:"wait",state,status:"Waiting in the firm model queue…"}}));
  await page.route(/\/api\/chat\/step\/?$/,route=>route.fulfill({json:{phase:"wait",state,status:"Waiting in the firm model queue…"}}));
  let cancellations=0;
  await page.route(/\/api\/chat\/cancel\/?$/,route=>{
    expect(route.request().postDataJSON()).toEqual({state});
    cancellations++;
    return route.fulfill({json:{phase:"done",text:"Stopped.",cancelled:true}});
  });
  await composer.fill("Synthetic cancellation QA");
  await page.getByRole("button",{name:"Send",exact:true}).click();
  const stop=page.getByRole("button",{name:"Stop reply"});
  await expect(stop).toBeVisible();
  const still=page.locator(".working-bar[role=status]").locator('[data-fold="working"]');
  await expect(still).toBeVisible();
  expect(await still.evaluate(el=>getComputedStyle(el,"::before").animationName)).toBe("none");
  expect(await stop.evaluate(el=>getComputedStyle(el).pointerEvents)).toBe("auto");
  // The active job belongs to Hatch, not another assistant the user opens.
  await page.setViewportSize({width:1365,height:900});
  await page.getByRole("button",{name:/^Operations/}).click();
  await expect(page.getByRole("textbox",{name:"Message Operations"})).toBeVisible();
  await expect(page.locator(".working-bar [data-fold=working]")).toHaveCount(0);
  await page.getByRole("button",{name:/^HatchPinned/}).click();
  await expect(stop).toBeVisible();
  await stop.click();
  await expect(page.locator(".bubble.agent").last()).toContainText("Stopped.");
  expect(cancellations).toBe(1);
});

test("memory settings add and forget a stored fact after reload",async({page})=>{
  await page.route("**/sw.js",route=>route.abort());
  await page.goto("/signin");
  await page.getByRole("button",{name:/Staff preview/}).click();
  await page.waitForURL(/\/chat/);
  await page.goto("/settings?tab=memory");
  const got=page.getByRole("button",{name:"Got it"});
  if(await got.isVisible().catch(()=>false))await got.click();
  const fact="Fictional tester prefers the Juniper project label.";
  const input=page.getByLabel("Add something to remember");
  await expect(input).toBeVisible();
  await input.fill(fact);
  await page.getByRole("button",{name:"Remember",exact:true}).click();
  await expect(page.getByText("Saved to memory.",{exact:true})).toBeVisible();
  await expect(page.getByRole("button",{name:`Forget ${fact}`})).toBeVisible();
  await page.reload();
  await expect(page.getByText(fact,{exact:true})).toBeVisible();
  await page.getByRole("button",{name:`Forget ${fact}`}).click();
  await expect(page.getByText("Removed from memory.",{exact:true})).toBeVisible();
  await expect(page.getByText(fact,{exact:true})).toHaveCount(0);
  await page.reload();
  await expect(page.getByLabel("Add something to remember")).toBeVisible();
  await expect(page.getByText(fact,{exact:true})).toHaveCount(0);
});

test("switching tester accounts never inherits the previous browser transcript", async ({page}) => {
  await page.route("**/sw.js", route => route.abort());
  await page.goto("/signin");
  await page.getByRole("button",{name:/Staff preview/}).click();
  await page.waitForURL(/\/chat/);
  await page.goto("/settings");
  const got=page.getByRole("button",{name:"Got it"});
  if(await got.isVisible().catch(()=>false)) await got.click();
  await page.evaluate(() => {
    localStorage.setItem("hatch-transcripts", JSON.stringify([{id:"fictional-private",agentId:"general",messages:[{id:"fixture",role:"user",text:"Fictional private account A"}]}]));
    localStorage.setItem("hatch-pending-jobs", "fictional-pending-state");
    localStorage.setItem("hatch-ethics-general", "fictional-private-charter");
  });
  await page.getByRole("button",{name:"Sign out",exact:true}).click();
  await page.waitForURL(/\/signin/);
  await expect(page.getByLabel("Your code")).toBeVisible();
  const privateKeys=["hatch-transcripts","hatch-pending-jobs","hatch-ethics-general"];
  expect(await page.evaluate(keys=>keys.map(key=>localStorage.getItem(key)),privateKeys)).toEqual([null,null,null]);
  await page.getByLabel("Your code").fill("HATCH-TEST");
  await page.getByRole("button",{name:"Sign in",exact:true}).click();
  await page.waitForURL(/\/chat/);
  await page.goto("/chat?agent=general");
  await expect(page.getByText("Fictional private account A",{exact:true})).toHaveCount(0);
});

test("the same signed account continues a completed conversation on two separate browser devices", async ({page,browser}) => {
  const run=Date.now();
  const first="Cross-device fixture first "+run;
  const follow="Cross-device fixture follow-up "+run;
  const signIn=async(p:typeof page)=>{
    await p.route("**/sw.js",route=>route.abort());
    await p.goto("/signin");
    await p.getByLabel("Your code").fill("HATCH-TEST");
    await p.getByRole("button",{name:"Sign in",exact:true}).click();
    await p.waitForURL(/\/chat/);
    await p.goto("/chat?agent=general");
    const got=p.getByRole("button",{name:"Got it"});
    if(await got.isVisible().catch(()=>false))await got.click();
    await expect(p.getByRole("textbox",{name:"Message Hatch"})).toBeVisible();
    await expect(p.getByRole("button",{name:"Dictate",exact:true})).toHaveCount(0);
    await expect(p.getByRole("button",{name:"Voice chat",exact:true})).toHaveCount(0);
  };
  await signIn(page);
  await page.getByRole("textbox",{name:"Message Hatch"}).fill(first);
  await page.getByRole("button",{name:"Send",exact:true}).click();
  await expect(page.locator(".bubble.agent").last()).not.toHaveText("");
  const before=await page.request.get("/api/threads");
  expect(before.ok()).toBe(true);
  const history=(await before.json()).threads as {id:string;messages:{text:string}[]}[];
  const thread=history.find(t=>t.messages.some(m=>m.text===first));
  expect(thread).toBeTruthy();
  const second=await browser.newContext({viewport:{width:390,height:844}});
  try {
    const other=await second.newPage();
    await signIn(other);
    await expect(other.getByText(first,{exact:true})).toBeVisible();
    await other.getByRole("textbox",{name:"Message Hatch"}).fill(follow);
    await other.getByRole("button",{name:"Send",exact:true}).click();
    await expect(other.locator(".bubble.agent").last()).not.toHaveText("");
    await expect.poll(async()=>{
      const response=await other.request.get("/api/threads");
      const data=await response.json();
      return data.threads.find((item:{id:string})=>item.id===thread!.id)?.messages.some((m:{text:string})=>m.text===follow);
    }).toBe(true);
    await page.reload();
    await expect(page.getByText(follow,{exact:true})).toBeVisible();
  } finally {await second.close();}
});
