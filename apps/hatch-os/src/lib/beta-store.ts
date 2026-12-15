import "./preview-overrides.ts";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BlobPreconditionFailedError, del, get, list, put } from "@vercel/blob";
import { createHash } from "node:crypto";
import { atomicWriteFile, withFileLock } from "./atomic-json.ts";
import { dailyMessageCap, safeCode } from "./testers.ts";

const ROOT = "hatch-beta";

function localRoot() {
  return process.env.HATCH_BETA_DIR || (process.env.VERCEL ? "/tmp/hatch-beta" : path.join(process.cwd(), ".beta-local"));
}

function blobEnabled() {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN);
}

async function readText(pathname: string, options: { signal?: AbortSignal; strict?: boolean } = {}): Promise<string | null> {
  if (blobEnabled()) {
    try {
      const blob = await get(`${ROOT}/${pathname}`, { access: "private", useCache: false, abortSignal: options.signal });
      if (!blob) return null;
      return await new Response(blob.stream).text();
    } catch (error) {
      if (options.strict) throw error;
      return null;
    }
  }
  const file = path.join(localRoot(), pathname);
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

async function writeText(pathname: string, body: string) {
  if (blobEnabled()) {
    await put(`${ROOT}/${pathname}`, body, {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: "application/json",
    });
    return;
  }
  const file = path.join(localRoot(), pathname);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
}

export async function deleteRecord(folder: string, name: string) {
  if (blobEnabled()) {
    await del(`${ROOT}/${folder}/${name}.json`);
    return;
  }
  try {
    unlinkSync(path.join(localRoot(), folder, `${name}.json`));
  } catch {
    /* already gone */
  }
}

export async function deleteFolder(folder: string): Promise<number> {
  if (blobEnabled()) {
    let deleted = 0;
    let cursor: string | undefined;
    do {
      const page = await list({ prefix: `${ROOT}/${folder}/`, cursor, limit: 100 });
      if (page.blobs.length) {
        await del(page.blobs.map((b) => b.url));
        deleted += page.blobs.length;
      }
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    return deleted;
  }
  const dir = path.join(localRoot(), folder);
  try {
    rmSync(dir, { recursive: true, force: true });
    return 1;
  } catch {
    return 0;
  }
}

export async function readRecord<T>(folder: string, name: string): Promise<T | null> {
  const raw = await readText(`${folder}/${name}.json`);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function saveRecord(folder: string, name: string, data: unknown) {
  await writeText(`${folder}/${name}.json`, JSON.stringify(data));
}

/** Strict versioned read for read-modify-write operations. Missing is not the
 * same as an unreadable record. A revision refers to the exact stored bytes. */
export async function readVersionedRecord<T>(folder:string,name:string):Promise<{value:T|null;revision:string|null}>{
  const pathname=`${folder}/${name}.json`;
  if(blobEnabled()){
    const blob=await get(`${ROOT}/${pathname}`,{access:"private",useCache:false});
    if(!blob)return {value:null,revision:null};
    if(blob.statusCode!==200||!blob.blob.etag)throw new Error("The stored record version could not be read.");
    return {value:JSON.parse(await new Response(blob.stream).text()) as T,revision:blob.blob.etag};
  }
  return readLocalVersioned<T>(path.join(localRoot(),pathname));
}

function readLocalVersioned<T>(file:string):{value:T|null;revision:string|null}{
  let raw:string;
  try{raw=readFileSync(file,"utf8");}
  catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return {value:null,revision:null};throw error;}
  return {value:JSON.parse(raw) as T,revision:createHash("sha256").update(raw).digest("hex")};
}

/** Compare-and-set. Retry the mutation only when an actual conflict is observed. */
export async function writeVersionedRecord(folder:string,name:string,data:unknown,expectedRevision:string|null):Promise<boolean>{
  const pathname=`${folder}/${name}.json`;
  const body=JSON.stringify(data);
  if(blobEnabled()){
    try{
      await put(`${ROOT}/${pathname}`,body,{access:"private",addRandomSuffix:false,allowOverwrite:expectedRevision!==null,contentType:"application/json",...(expectedRevision===null?{}:{ifMatch:expectedRevision})});
      return true;
    }catch(error){
      if(error instanceof BlobPreconditionFailedError)return false;
      // Create-only conflicts are not consistently typed by older Blob SDKs.
      // Confirm a different revision before treating an ambiguous write as a conflict.
      const current=await readVersionedRecord(folder,name);
      if(current.revision!==expectedRevision)return false;
      throw error;
    }
  }
  const file=path.join(localRoot(),pathname);
  return withFileLock(file,()=>{
    if(readLocalVersioned(file).revision!==expectedRevision)return false;
    atomicWriteFile(file,body);
    return true;
  });
}

/** Bounded parallelism avoids a long serial Blob download chain without adding extra reads. */
export async function readInBatches<T, R>(items: T[], parallelism: number, read: (item: T) => Promise<R>): Promise<R[]> {
  const limit = Math.max(1, Math.min(8, Math.floor(parallelism) || 1));
  const out: R[] = [];
  for (let i = 0; i < items.length; i += limit) out.push(...await Promise.all(items.slice(i, i + limit).map(read)));
  return out;
}

export async function readRecords<T>(folder: string, options: { parallelism?: number; strict?: boolean; signal?: AbortSignal } = {}): Promise<T[]> {
  if (blobEnabled()) {
    const found: T[] = [];
    let cursor: string | undefined;
    do {
      const page = await list({ prefix: `${ROOT}/${folder}/`, cursor, limit: 100, abortSignal: options.signal });
      const records = await readInBatches(page.blobs, options.parallelism || 1, async (blob) => {
        const raw = await readText(blob.pathname.replace(`${ROOT}/`, ""), options);
        if (!raw) return null;
        try { return JSON.parse(raw) as T; }
        catch (error) { if (options.strict) throw error; return null; }
      });
      for (const record of records) if (record !== null) found.push(record);
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    return found;
  }
  const dir = path.join(localRoot(), folder);
  const found: T[] = [];
  const walk = (current: string) => {
    let names: string[] = [];
    try {
      names = readdirSync(current);
    } catch {
      return;
    }
    for (const name of names) {
      const full = path.join(current, name);
      if (name.endsWith(".json") && statSync(full).isFile()) {
        try {
          found.push(JSON.parse(readFileSync(full, "utf8")) as T);
        } catch {
          /* skip */
        }
      } else if (statSync(full).isDirectory()) {
        walk(full);
      }
    }
  };
  walk(dir);
  return found;
}

export async function consumeDailyMessage(code: string): Promise<{ ok: boolean; used: number; cap: number }> {
  const cap = dailyMessageCap();
  const day = new Date().toISOString().slice(0, 10);
  // Preview/test deployments count separately so automated QA never eats a tester's real daily quota.
  const prefix = process.env.VERCEL_ENV && process.env.VERCEL_ENV !== "production" ? `usage-${process.env.VERCEL_ENV}` : "usage";
  const key = `${prefix}/${safeCode(code)}/${day}`;
  let used = 0;
  try {
    const raw = await readText(`${key}.json`);
    if (raw) used = Number(JSON.parse(raw).count) || 0;
  } catch {
    return { ok: true, used: 0, cap };
  }
  if (used >= cap) return { ok: false, used, cap };
  const next = used + 1;
  try {
    await writeText(`${key}.json`, JSON.stringify({ count: next, day }));
  } catch {
    return { ok: true, used, cap };
  }
  return { ok: true, used: next, cap };
}
