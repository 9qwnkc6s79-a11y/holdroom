import {zonedTime} from "../routines/cron.ts";
import {resolveTimeZone} from "./user-context.ts";

export type CalendarRange={from:string;to:string};

/** Calendar API bounds are [local midnight, next local midnight), not fixed-offset days. */
export function calendarWindow(range:CalendarRange|undefined, timeZone=resolveTimeZone(process.env.HATCH_TIME_ZONE), now=Date.now()):{start:string;end:string}{
  if(!range)return {start:new Date(now).toISOString(),end:new Date(now+14*86400000).toISOString()};
  const [y,m,d]=range.from.split("-").map(Number);
  const [ey,em,ed]=range.to.split("-").map(Number);
  return {start:zonedTime(y,m,d,0,0,timeZone).toISOString(),end:zonedTime(ey,em,ed+1,0,0,timeZone).toISOString()};
}

/** Convert timed events into the same local wall clock used to understand 'today'.
 * All-day dates and already-local times are left intact. */
export function localCalendarTimestamp(value:string|undefined,timeZone=resolveTimeZone(process.env.HATCH_TIME_ZONE),assumeUtc=false):string|undefined{
  if(!value)return undefined;
  if(/^\d{4}-\d{2}-\d{2}$/.test(value))return value;
  const hasZone=/[zZ]$|[+-]\d{2}:\d{2}$/.test(value);
  if(!hasZone&&!assumeUtc)return value;
  const date=new Date(hasZone?value:value+"Z");
  if(Number.isNaN(+date))return undefined;
  const parts=new Intl.DateTimeFormat("en-CA",{timeZone,year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).formatToParts(date);
  const get=(key:string)=>parts.find(p=>p.type===key)?.value||"";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}`;
}

export function calendarHitInRange(start:string|undefined,end:string|undefined,range:CalendarRange):boolean{
  if(!start)return true;
  const startDay=start.slice(0,10);
  if(startDay>range.to)return false;
  if(startDay>=range.from)return true;
  if(!end)return false;
  const endDay=end.slice(0,10);
  if(endDay>range.from)return true;
  if(endDay<range.from)return false;
  // All-day end dates are exclusive; an event ending exactly at midnight
  // does not occupy the next day, but a 12:15 AM end does.
  const clock = /T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(end);
  return Boolean(clock && (Number(clock[1]) || Number(clock[2]) || Number(clock[3] || 0)));
}
