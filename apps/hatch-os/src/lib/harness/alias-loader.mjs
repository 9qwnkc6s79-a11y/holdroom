import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

function withExtension(fileUrl) {
  const file = fileURLToPath(fileUrl);
  if (existsSync(file)) return fileUrl.href;
  const ext = [".ts", ".tsx", ".js"].find((candidate) => existsSync(file + candidate));
  return ext ? new URL(fileUrl.href + ext).href : fileUrl.href;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  if (specifier.startsWith("@/")) {
    const root = new URL("../../", import.meta.url);
    return nextResolve(withExtension(new URL(specifier.slice(2), root)), context);
  }
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL && !/\.[cm]?[jt]sx?$/.test(specifier)) {
    return nextResolve(withExtension(new URL(specifier, context.parentURL)), context);
  }
  return nextResolve(specifier, context);
}
