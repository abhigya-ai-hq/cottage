import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";
import { TanStackRouterVite } from "@tanstack/router-plugin/vite";
import { validateReleaseConfigFromEnv } from "./scripts/validate-release-config.ts";

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  // A release build is explicit, not inferred from production mode: normal
  // production-shaped builds and tests keep the placeholder pin and an unset
  // proxy instead of requiring release secrets.
  const releaseBuild = process.env.COTTAGE_RELEASE_BUILD === "1";
  // TinyASR is opt-in at build time; an unset value keeps today's flag-off
  // desktop/Android and browser paths.
  const tinyasr = process.env.COTTAGE_TINYASR === "1";
  // Tauri builds compile with native release-floor ownership; browser builds
  // compile with IndexedDB ownership. This is fixed at build time.
  const tauriBuild = Boolean(process.env.TAURI_ENV_PLATFORM);
  const admissionOwnerModule = path.resolve(
    __dirname,
    tauriBuild
      ? "./src/m1/releaseTrust/admissionOwnerNative.ts"
      : "./src/m1/releaseTrust/admissionOwner.ts"
  );
  if (releaseBuild) {
    validateReleaseConfigFromEnv(process.env, process.cwd());
  }

  // The auth service in development. The browser calls the same-origin
  // `/api/auth` path; only this dev server knows the upstream target.
  const env = loadEnv(mode, process.cwd(), "");
  const authDevTarget =
    env.VITE_AUTH_DEV_TARGET?.trim() ||
    process.env.VITE_AUTH_DEV_TARGET?.trim() ||
    "http://localhost:3001";

  return {
    define: {
      __COTTAGE_RELEASE_BUILD__: JSON.stringify(releaseBuild),
      __COTTAGE_TINYASR__: JSON.stringify(tinyasr)
    },
    plugins: [TanStackRouterVite({ autoCodeSplitting: true }), react()],
    resolve: {
      alias: [
        {
          find: /^.*releaseTrust\/admissionOwner$/,
          replacement: admissionOwnerModule
        },
        { find: "@", replacement: path.resolve(__dirname, "./src") }
      ]
    },
    optimizeDeps: {
      // Vite cannot emit the SQLite WASM binary or the Evolu worker URLs from
      // prebundled dependencies. Exclude the whole Evolu runtime so its
      // `new URL("*.worker.js", import.meta.url)` calls are transformed.
      exclude: ["@evolu/common", "@evolu/web", "@evolu/sqlite-wasm"]
    },
    server: {
      // Bind to 0.0.0.0 so the iOS simulator can reach the dev server (dev-only).
      host: "0.0.0.0",
      port: 5173,
      strictPort: true,
      proxy: {
        "/api/auth": {
          target: authDevTarget,
          changeOrigin: false,
          // Append the peer address. The auth service must trust only the
          // addresses its edge actually appends.
          xfwd: true
        },
        // The relay HTTP API has no CORS for the Vite dev origin. Vite matches
        // these prefixes in insertion order, so the longer "/relay-b" must come
        // before "/relay".
        "/relay-b": {
          target: "http://127.0.0.1:4411",
          changeOrigin: true,
          rewrite: (requestPath) => requestPath.replace(/^\/relay-b/, "")
        },
        "/relay": {
          target: "http://127.0.0.1:4401",
          changeOrigin: true,
          rewrite: (requestPath) => requestPath.replace(/^\/relay/, "")
        },
        // The envelope service has no CORS. Set VITE_ENVELOPE_URL=/envelope
        // to use this same-origin proxy; the loopback default is direct.
        // Vite matches these prefixes in insertion order, so "/envelope-b"
        // must come before "/envelope".
        "/envelope-b": {
          target: "http://127.0.0.1:4412",
          changeOrigin: true,
          rewrite: (requestPath) => requestPath.replace(/^\/envelope-b/, "")
        },
        "/envelope": {
          target: "http://127.0.0.1:4402",
          changeOrigin: true,
          rewrite: (requestPath) => requestPath.replace(/^\/envelope/, "")
        }
      }
    }
  };
});
