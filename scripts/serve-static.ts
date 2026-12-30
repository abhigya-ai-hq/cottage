#!/usr/bin/env bun
/**
 * Minimal static file server for the Storybook build.
 *
 * Exists so `ui:shot` and the visual-regression suite can run against the same
 * deterministic, auth-free fixture: the static Storybook output. No extra
 * dependency, no dev server, no backend.
 *
 * Usage: bun scripts/serve-static.ts [root] [port]
 */

import { extname, resolve } from "node:path";
import { BUILD_STAMP_PATH, buildStamp } from "./storybook-build";

const root = resolve(process.argv[2] ?? "storybook-static");
const port = Number(process.argv[3] ?? 6106);
const stamp = buildStamp(root);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8"
};

const server = Bun.serve({
  port,
  hostname: "127.0.0.1",
  async fetch(request) {
    const url = new URL(request.url);
    let pathname = decodeURIComponent(url.pathname);
    if (pathname.endsWith("/")) pathname += "index.html";

    // Lets the suite prove that a server it reuses is this build's server.
    if (pathname === BUILD_STAMP_PATH) {
      return new Response(stamp, {
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }
      });
    }

    const filePath = resolve(root, `.${pathname}`);
    if (filePath !== root && !filePath.startsWith(`${root}/`)) {
      return new Response("forbidden", { status: 403 });
    }

    const file = Bun.file(filePath);
    if (await file.exists()) {
      return new Response(file, {
        headers: {
          "content-type": MIME[extname(filePath)] ?? "application/octet-stream",
          "cache-control": "no-store"
        }
      });
    }

    // Storybook is a single-page app; fall back to its shell.
    if (!extname(pathname)) {
      const index = Bun.file(resolve(root, "index.html"));
      if (await index.exists()) {
        return new Response(index, {
          headers: { "content-type": MIME[".html"], "cache-control": "no-store" }
        });
      }
    }

    return new Response("not found", { status: 404 });
  }
});

console.log(`serving ${root} (build ${stamp}) at http://127.0.0.1:${server.port}`);
