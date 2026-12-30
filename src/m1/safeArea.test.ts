import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";

/**
 * The edge-to-edge contract, asserted statically.
 *
 * The page now draws under the status and navigation bars, and Android cannot
 * be run on the machine that checks a pull request: there is no emulator here,
 * and a screenshot of a phone is not something the repository can hold. What
 * can be proved is proved below — the viewport asks for `cover`, the activity
 * pads only what still needs padding, the values it publishes reach the page
 * and survive a reload, the bars are transparent and their icons follow the
 * theme the page is showing. Without these, the regression is visible only on
 * hardware, which is exactly the review this file replaces.
 *
 * Each assertion names the file and the string it looked for, so a failure
 * reads as the fix rather than as a diff.
 *
 *   bun test src/m1/safeArea.test.ts
 */

const M1 = import.meta.dir;
const ROOT = resolve(M1, "..", "..");

const ACTIVITY = "src-tauri/gen/android/app/src/main/java/ai/cottage/app/MainActivity.kt";
const MANIFEST = "src-tauri/gen/android/app/src/main/AndroidManifest.xml";
const THEMES = "src-tauri/gen/android/app/src/main/res/values/themes.xml";
const THEMES_NIGHT = "src-tauri/gen/android/app/src/main/res/values-night/themes.xml";
const CSS = "src/m1/m1.css";
const CHAT = "src/m1/M1Chat.tsx";
const APP = "src/m1/M1App.tsx";
const SIDEBAR = "src/m1/M1Sidebar.tsx";
const SHEET = "src/m1/ui/M1Sheet.tsx";
const SETTINGS = "src/m1/settings/M1SettingsPage.tsx";
const AUTH = "src/components/AuthPageLayout.tsx";

function read(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), "utf8");
}

const HTML = read("index.html");
const STYLESHEET = read(CSS);
const ACTIVITY_SOURCE = read(ACTIVITY);

/**
 * One function from `MainActivity.kt`, from its signature line to the first
 * closing brace at the function's own indent. Assertions can then talk about
 * what a method does without matching a name in a comment somewhere else.
 */
function activityFunction(signature: string): string {
  const body = new RegExp(`${signature}[\\s\\S]*?\\n    \\}`).exec(ACTIVITY_SOURCE)?.[0];
  return body ?? "";
}

const PUBLISH = activityFunction("private fun publishSafeArea");
const WEB_VIEW_CREATE = activityFunction("override fun onWebViewCreate");
const INSTALL = activityFunction("private fun installDocumentClient");
const RESUME = activityFunction("override fun onResume");
const REPAINT = activityFunction("private fun repaintWebViewAfterResume");
const FOCUS = activityFunction("override fun onWindowFocusChanged");
const CONFIGURATION = activityFunction("override fun onConfigurationChanged");
const THEME = activityFunction("private fun refreshBarIconAppearance");

/**
 * Every text file under `src/`, tests excluded. The stories are included on
 * purpose: a story that still writes the browser inset is a page a reader can
 * open without the variable, and `ui:check` would render it.
 */
function sources(dir: string): string[] {
  const found: string[] = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...sources(path));
      continue;
    }
    if (!/\.(?:ts|tsx|css|md)$/.test(entry.name)) continue;
    if (/\.test\.(?:ts|tsx)$/.test(entry.name)) continue;
    found.push(path);
  }

  return found;
}

/** Path as the repository prints it: `src/m1/M1Chat.tsx`, never `../`. */
function repoPath(path: string): string {
  return path.slice(ROOT.length + 1);
}

describe("the viewport", () => {
  test("index.html asks the page to draw under the bars", () => {
    // Without `cover` the browser letterboxes the layout viewport and the
    // activity's padding has nothing to give back.
    const content = /<meta\s+name="viewport"\s+content="([\s\S]*?)"/i.exec(HTML)?.[1] ?? "";
    const missing = ["viewport-fit=cover"].filter((token) => !content.includes(token));

    expect(
      `index.html: the viewport meta "${content}" is missing ${missing.join(", ") || "nothing"}`
    ).toBe(`index.html: the viewport meta "${content}" is missing nothing`);
  });
});

describe("the inset alias", () => {
  test("m1.css names the variables the padding sites read", () => {
    // The activity publishes the bar heights; the browser inset stays as the
    // fallback so a page served outside the app still clears the home
    // indicator. A padding site reads the alias, never the nested `var()`.
    const missing = ["--m1-safe-b:", "--m1-safe-t:"].filter((token) => !STYLESHEET.includes(token));

    expect(`${CSS} is missing ${missing.join(", ") || "nothing"}`).toBe(
      `${CSS} is missing nothing`
    );
  });

  test("the alias keeps the zero fallback under the browser inset", () => {
    // A page served outside the app, or a WebView that never publishes, gets
    // `env()` and then `0px`. Losing the `0px` turns the declaration invalid
    // and the padding collapses instead of falling back in order.
    const missing = ["env(safe-area-inset-bottom, 0px)", "env(safe-area-inset-top, 0px)"].filter(
      (token) => !STYLESHEET.includes(token)
    );

    expect(`${CSS} is missing the fallback ${missing.join(", ") || "nothing"}`).toBe(
      `${CSS} is missing the fallback nothing`
    );
  });

  test("no source outside the stylesheet reads the browser inset", () => {
    // `env(safe-area-inset-bottom)` is 0 on Android, so a site that still reads
    // it loses the gesture bar entirely, and the top has the same problem once
    // the page owns that space. The stylesheet is the one exception: it is
    // where the alias names that inset as the fallback.
    const offenders = sources(resolve(ROOT, "src"))
      .filter((path) => repoPath(path) !== CSS)
      .filter((path) => readFileSync(path, "utf8").includes("env(safe-area-inset"))
      .map(repoPath);

    expect(
      `env(safe-area-inset belongs only in ${CSS}; still found in ${
        offenders.join(", ") || "nothing"
      }`
    ).toBe(`env(safe-area-inset belongs only in ${CSS}; still found in nothing`);
  });
});

describe("the activity", () => {
  test("the view pads only the landscape cutout sides and the keyboard", () => {
    // The page draws under the status and navigation bars and clears the top
    // with `--m1-safe-top`, which already includes the portrait cutout. A
    // native top would clear that space twice. The IME and a landscape cutout
    // still shrink the page.
    const setPadding = /view\.setPadding\(([\s\S]*?)\n\s*\)/.exec(ACTIVITY_SOURCE)?.[1] ?? "";
    const call = `view.setPadding(${setPadding.trim()})`;
    const missing = ["bars.left", "bars.right", "ime.bottom"].filter(
      (token) => !setPadding.includes(token)
    );
    const forbidden = ["bars.top", "cutout.top", "bars.bottom"].filter((token) =>
      setPadding.includes(token)
    );

    expect(`${ACTIVITY}: ${call} is missing ${missing.join(", ") || "nothing"}`).toBe(
      `${ACTIVITY}: ${call} is missing nothing`
    );
    expect(`${ACTIVITY}: ${call} still passes ${forbidden.join(", ") || "nothing"}`).toBe(
      `${ACTIVITY}: ${call} still passes nothing`
    );
  });

  test("the activity publishes both inset heights to the page", () => {
    // The header and the composer are the two surfaces that need the bar
    // heights, and CSS cannot measure a native inset this page never receives.
    // The property names have to live in the script, not in a comment.
    const missing = [
      "style.setProperty('--m1-safe-top'",
      "style.setProperty('--m1-safe-bottom'"
    ].filter((token) => !PUBLISH.includes(token));

    expect(`${ACTIVITY}: publishSafeArea is missing ${missing.join(", ") || "nothing"}`).toBe(
      `${ACTIVITY}: publishSafeArea is missing nothing`
    );
  });

  test("the published heights are CSS pixels, not raw inset pixels", () => {
    // `WindowInsetsCompat` reports physical pixels and a CSS custom property is
    // read in CSS pixels, which are density-independent. Publishing the raw
    // inset scales every padding site by the display density — 2.8x on a 450
    // dpi phone — and the page clears a band nearly three times the bar it
    // draws under.
    //
    // The arithmetic is pinned as arithmetic, not as a name: the operator and
    // the rounding are read back out of the helper and applied to the reporting
    // device's own numbers, so a helper that multiplies or rounds down fails on
    // the values it produces. The densities are the view's, because the padding
    // the conversion mirrors is the WebView's.
    const helper = activityFunction("private fun cssPixels");
    const takesBoth = /private fun cssPixels\(pixels: Int, density: Float\): Int/.test(helper);
    const operator = /pixels\s*([*/])\s*density\.toDouble\(\)/.exec(helper)?.[1];
    const roundsUp = /ceil\(\s*pixels\s*[*/]\s*density\.toDouble\(\)\s*\)\.toInt\(\)/.test(helper);
    const convert = (pixels: number, density: number) =>
      operator === "*" ? Math.ceil(pixels * density) : Math.ceil(pixels / density);

    expect(`${ACTIVITY}: the inset conversion is ${helper === "" ? "missing" : "present"}`).toBe(
      `${ACTIVITY}: the inset conversion is present`
    );
    expect(
      `${ACTIVITY}: cssPixels ${takesBoth ? "takes" : "does not take"} (pixels, density)`
    ).toBe(`${ACTIVITY}: cssPixels takes (pixels, density)`);

    // 127 physical is the top inset on the 450 dpi device this was reported on,
    // 68 its gesture bar, and a hidden bar is zero. These are the values the
    // shipped operator produces, so a helper that multiplies fails here on the
    // number rather than on a missing token.
    const off = (
      [
        [127, 2.8125, 46],
        [68, 2.8125, 25],
        [0, 2.8125, 0]
      ] as const
    )
      .filter(([pixels, density, expected]) => convert(pixels, density) !== expected)
      .map(
        ([pixels, density, expected]) => `${pixels} is ${convert(pixels, density)}, not ${expected}`
      );

    expect(`${ACTIVITY}: ${off.join("; ") || "no inset converts wrong"}`).toBe(
      `${ACTIVITY}: no inset converts wrong`
    );
    expect(
      `${ACTIVITY}: cssPixels ${operator === "/" ? "divides" : "does not divide"} by the density ` +
        `and ${roundsUp ? "rounds up once" : "does not round up once"}`
    ).toBe(`${ACTIVITY}: cssPixels divides by the density and rounds up once`);

    // Both values, and the density they are divided by, have to sit in the
    // insets listener; a token anywhere else in the file proves nothing.
    const listener =
      /ViewCompat\.setOnApplyWindowInsetsListener[\s\S]*?\n        \}/.exec(ACTIVITY_SOURCE)?.[0] ??
      "";
    const readsViewDensity = listener.includes("view.resources.displayMetrics.density");
    const missing = ["cssPixels(bars.top, density)", "cssPixels(bars.bottom, density)"].filter(
      (token) => !listener.includes(token)
    );
    const raw = ["safeTop = bars.top", "else bars.bottom"].filter((token) =>
      listener.includes(token)
    );

    expect(
      `${ACTIVITY}: cssPixels ${readsViewDensity ? "reads" : "does not read"} the view's density`
    ).toBe(`${ACTIVITY}: cssPixels reads the view's density`);
    expect(`${ACTIVITY}: the listener publishes ${raw.join(", ") || "nothing"} raw`).toBe(
      `${ACTIVITY}: the listener publishes nothing raw`
    );
    expect(
      `${ACTIVITY}: the listener is missing the conversion for ${missing.join(", ") || "nothing"}`
    ).toBe(`${ACTIVITY}: the listener is missing the conversion for nothing`);
  });

  test("the cache moves only from the script's return value", () => {
    // `onWebViewCreate` runs before `loadUrl` commits, so recording the values
    // at the call would cache a write that the navigation wipes. Only the
    // value callback proves the write reached a document.
    const passedCallback = /evaluateJavascript\([\s\S]*?\)\s*\{\s*value\s*->/.test(PUBLISH);
    const cachedAfter = /\)\s*\{\s*value\s*->[\s\S]*?publishedSafeTop = top/.test(PUBLISH);

    expect(
      `${ACTIVITY}: publishSafeArea ${passedCallback ? "passes" : "does not pass"} a value callback`
    ).toBe(`${ACTIVITY}: publishSafeArea passes a value callback`);
    expect(
      `${ACTIVITY}: publishSafeArea ${cachedAfter ? "records" : "does not record"} the values from it`
    ).toBe(`${ACTIVITY}: publishSafeArea records the values from it`);
  });

  test("a new document gets the heights without waiting for an inset", () => {
    // A reload drops the inline properties, and no inset moves afterwards, so
    // the same script is registered for every document the WebView loads. The
    // call has to be the one inside `publishSafeArea`: both tokens also live in
    // the helper it calls, so a name-only check would pass with the call gone.
    const calls = PUBLISH.includes("registerDocumentScript(view, script)");
    const missing = ["addDocumentStartJavaScript", "DOCUMENT_START_SCRIPT"].filter(
      (token) => !ACTIVITY_SOURCE.includes(token)
    );

    expect(
      `${ACTIVITY}: publishSafeArea ${calls ? "registers" : "does not register"} the document script`
    ).toBe(`${ACTIVITY}: publishSafeArea registers the document script`);
    expect(`${ACTIVITY} is missing ${missing.join(", ") || "nothing"}`).toBe(
      `${ACTIVITY} is missing nothing`
    );
  });

  test("the cache is keyed to the document, not only to the value", () => {
    // `about:blank` accepts the write during a navigation and answers with the
    // matching value, so a values-only cache would count the incoming document
    // as published. A generation advances when a page finishes loading, the
    // publish is gated on it, and the callback records the generation it was
    // made in.
    const advances = /onPageFinished[\s\S]*?documentGeneration \+= 1/.test(ACTIVITY_SOURCE);
    const gated = /generation == publishedGeneration/.test(PUBLISH);
    const stamped = /publishedGeneration = generation/.test(PUBLISH);

    expect(
      `${ACTIVITY}: ${advances ? "advances" : "does not advance"} the generation on load, ` +
        `the publish is ${gated ? "gated" : "not gated"} on it, and the callback is ${
          stamped ? "stamped" : "not stamped"
        }`
    ).toBe(
      `${ACTIVITY}: advances the generation on load, the publish is gated on it, and the callback is stamped`
    );
  });

  test("the document client is installed after wry has set its own", () => {
    // `wry` fires `onWebViewCreate` from `setWebView` and installs its own
    // `RustWebViewClient` after that returns, so a wrapper installed here is
    // replaced and no generation ever advances. The install is posted, so it
    // runs after wry's client exists, and it wraps whatever is assigned then.
    const postAt = WEB_VIEW_CREATE.indexOf("webView.post");
    const installAt = WEB_VIEW_CREATE.indexOf("installDocumentClient(webView)");
    const deferred = postAt !== -1 && installAt > postAt;
    const wraps = /view\.webViewClient = DocumentWebViewClient\(delegate\)/.test(INSTALL);

    expect(
      `${ACTIVITY}: the install is ${deferred ? "posted" : "not posted"} after wry sets its client`
    ).toBe(`${ACTIVITY}: the install is posted after wry sets its client`);
    expect(`${ACTIVITY}: the wrapper ${wraps ? "wraps" : "replaces"} the client in place`).toBe(
      `${ACTIVITY}: the wrapper wraps the client in place`
    );
  });

  test("focus and resume republish and re-ask the theme", () => {
    // A page that missed a publish is recovered when it is looked at again,
    // and the icon colour follows the theme the page is showing then.
    const missing = [
      ["onResume", RESUME],
      ["onWindowFocusChanged", FOCUS]
    ]
      .filter(([, body]) => {
        const text = body as string;
        return (
          !text.includes("publishSafeArea(force = true)") ||
          !text.includes("refreshBarIconAppearance")
        );
      })
      .map(([name]) => name);

    expect(`${ACTIVITY} re-publishes in ${missing.join(", ") || "nothing"}`).toBe(
      `${ACTIVITY} re-publishes in nothing`
    );
  });

  test("resume reattaches the WebView surface instead of leaving a blank page", () => {
    // A WebView resumed after sitting in the background can keep a blank
    // surface until a touch or scroll forces a draw. The activity bounces the
    // view's visibility across two frames and invalidates it to repaint.
    const calls = RESUME.includes("repaintWebViewAfterResume()");
    const hides = REPAINT.includes("view.visibility = View.INVISIBLE");
    const shows = REPAINT.includes("view.visibility = View.VISIBLE");
    const invalidates = REPAINT.includes("view.invalidate()");
    const ordered =
      REPAINT.indexOf("View.INVISIBLE") < REPAINT.indexOf("View.VISIBLE") &&
      REPAINT.indexOf("View.VISIBLE") < REPAINT.indexOf("view.invalidate()");

    expect(
      `${ACTIVITY}: onResume ${calls ? "calls" : "omits"} the repaint helper, ` +
        `visibility bounce ${hides && shows ? "is present" : "is missing"}, ` +
        `invalidate ${invalidates ? "is present" : "is missing"} in ${
          ordered ? "order" : "the wrong order"
        }`
    ).toBe(
      `${ACTIVITY}: onResume calls the repaint helper, visibility bounce is present, invalidate is present in order`
    );
  });

  test("runtime configuration changes do not recreate the activity", () => {
    // A USB connection can switch the phone into a desktop display mode and
    // change the display density, navigation mode and input devices. If the
    // manifest does not claim those changes the system destroys the activity,
    // wry builds a fresh WebView, and the page reloads to its opening gate,
    // dropping the chat draft. `wm density` reproduces the same restart.
    const activityTag = /<activity[\s\S]*?>/.exec(read(MANIFEST))?.[0] ?? "";
    const declared = new Set(
      (/android:configChanges="([^"]*)"/.exec(activityTag)?.[1] ?? "").split("|").filter(Boolean)
    );
    const required = [
      "orientation",
      "screenSize",
      "smallestScreenSize",
      "screenLayout",
      "keyboard",
      "keyboardHidden",
      "locale",
      "uiMode",
      "density",
      "fontScale",
      "navigation",
      "touchscreen",
      "colorMode",
      "layoutDirection",
      "fontWeightAdjustment"
    ];
    const missing = required.filter((flag) => !declared.has(flag));

    expect(`${MANIFEST} configChanges is missing ${missing.join(", ") || "nothing"}`).toBe(
      `${MANIFEST} configChanges is missing nothing`
    );
    expect(ACTIVITY_SOURCE).toContain("requestApplyInsets()");
    expect(CONFIGURATION).toContain("requestApplyInsets()");
  });

  test("the navigation bar scrim is off", () => {
    // Contrast enforcement paints a translucent strip over a transparent
    // navigation bar on API 29+, which is a band across the page.
    const off = /window\.isNavigationBarContrastEnforced = false/.test(ACTIVITY_SOURCE);

    expect(
      `${ACTIVITY}: isNavigationBarContrastEnforced = false is ${off ? "set" : "missing"}`
    ).toBe(`${ACTIVITY}: isNavigationBarContrastEnforced = false is set`);
  });

  test("the bar icons follow the theme the page is showing", () => {
    // The pixels behind the bars follow the app's stored theme, which native
    // code cannot read; the icons have to ask the page instead of guessing
    // from `uiMode`, with `uiMode` only as the fallback.
    const asks = ["classList", "colorScheme"].every((token) => ACTIVITY_SOURCE.includes(token));
    const applies = /isAppearanceLightStatusBars = !dark/.test(ACTIVITY_SOURCE);
    const fallback = /else -> isOsNight\(\)/.test(THEME);

    expect(
      `${ACTIVITY}: page theme ${
        asks ? "asked" : "never asked"
      }, icons ${applies ? "follow it" : "do not follow it"}, OS ${
        fallback ? "used as fallback" : "not used as fallback"
      }`
    ).toBe(`${ACTIVITY}: page theme asked, icons follow it, OS used as fallback`);
  });
});

describe("the bars", () => {
  test("both themes give the navigation bar a transparent colour", () => {
    // The bar now sits over the page, so an opaque colour would paint a strip
    // across whatever the page draws there.
    const item = '<item name="android:navigationBarColor">@android:color/transparent</item>';
    const missing = [THEMES, THEMES_NIGHT]
      .filter((relPath) => !read(relPath).includes(item))
      .map((relPath) => `${relPath} (${item})`);

    expect(`transparent navigation bar missing in ${missing.join(", ") || "nothing"}`).toBe(
      "transparent navigation bar missing in nothing"
    );
  });
});

describe("the web surfaces", () => {
  test("the chat column and the composer still take their inset", () => {
    // The bottom of the composer and the top of the column were the two sites
    // this lane changed. Pin the positive side too: a revert to `pb-4` or a
    // deleted top inset leaves the bar uncovered and every negative assertion
    // above still passes.
    const missing = [
      [CHAT, "pb-[calc(var(--m1-safe-b)+16px)]"],
      [CHAT, "pt-[var(--m1-safe-t)]"],
      [SIDEBAR, "pt-[var(--m1-safe-t)]"]
    ]
      .filter(([relPath, token]) => !read(relPath).includes(token))
      .map(([relPath, token]) => `${relPath} (${token})`);

    expect(`inset missing from ${missing.join(", ") || "nothing"}`).toBe(
      "inset missing from nothing"
    );
  });

  test("the settings header takes exactly one top offset", () => {
    // A sticky offset resolves from the scrollport's padded origin, so the top
    // inset on the scrolling root would pin the header one bar height too low
    // and rows would paint in the strip above it. The inset belongs on a
    // non-scrolling wrapper, and the header sticks to zero.
    const source = read(SETTINGS);
    const root = /id="m1-settings-page"[\s\S]*?className="([^"]*)"/.exec(source)?.[1] ?? "";
    const header = /className="(sticky [^"]*)"/.exec(source)?.[1] ?? "";
    const wrapper = /className="(pt-\[var\(--m1-safe-t\)\][^"]*)"/.exec(source)?.[1] ?? "";
    const rootPads = root.includes("pt-[var(--m1-safe-t)]");
    const headerPads = header.includes("top-[var(--m1-safe-t)]");
    const wrapperPads = wrapper.includes("pt-[var(--m1-safe-t)]");

    expect(`${SETTINGS}: the scroll root ${rootPads ? "still pads" : "does not pad"} the top`).toBe(
      `${SETTINGS}: the scroll root does not pad the top`
    );
    expect(
      `${SETTINGS}: the header ${headerPads ? "double-counts" : "takes"} the inset as its offset`
    ).toBe(`${SETTINGS}: the header takes the inset as its offset`);
    expect(`${SETTINGS}: the wrapper ${wrapperPads ? "carries" : "misses"} the top inset`).toBe(
      `${SETTINGS}: the wrapper carries the top inset`
    );
  });

  test("every other full-bleed surface clears the bars", () => {
    // These draw from edge to edge now, so each one owns the bar it reaches:
    // the two gates in the chat, the owner page and the two overlays in the
    // app shell, and the full-height side sheet.
    const missing = [
      [CHAT, "pt-[calc(var(--m1-safe-t)+24px)]", "the auth gate"],
      [
        CHAT,
        'className="flex h-dvh min-h-dvh w-full flex-col overflow-y-auto bg-m1-canvas pb-[var(--m1-safe-b)] pt-[var(--m1-safe-t)] text-m1-ink"',
        "the owner gate"
      ],
      [
        CHAT,
        "absolute inset-0 z-10 flex flex-col bg-m1-canvas pb-[var(--m1-safe-b)] pt-[var(--m1-safe-t)]",
        "the project-home slot"
      ],
      [
        SETTINGS,
        "bg-m1-canvas pb-[var(--m1-safe-b)] focus:outline-none",
        "the settings page"
      ],
      [SETTINGS, "pt-[var(--m1-safe-t)]", "the settings inset wrapper"],
      [SETTINGS, "sticky top-0 z-20", "the settings header"],
      [APP, "pt-[calc(var(--m1-safe-t)+96px)]", "the owner page"],
      [APP, "sm:pt-[calc(var(--m1-safe-t)+24px)]", "the link and add-device overlays"],
      [SHEET, "pt-[calc(var(--m1-safe-t)+24px)]", "the side sheet header"],
      [SHEET, "pb-[calc(var(--m1-safe-b)+16px)]", "the side sheet footer"]
    ]
      .filter(([relPath, token]) => !read(relPath).includes(token))
      .map(([relPath, token, name]) => `${name} (${relPath}: ${token})`);

    expect(`bar clearance missing from ${missing.join(", ") || "nothing"}`).toBe(
      "bar clearance missing from nothing"
    );
  });

  test("the auth page clears the bars on both variants", () => {
    // The auth page is `fixed inset-0`, so it starts at the window's top edge
    // and no ancestor can clear the bars for it. The sand bar is the first thing
    // on a phone, and it was sitting in the status bar, under the display
    // cutout, with the wordmark behind the front camera.
    const source = read(AUTH);
    const sandBar = /className="(m1-auth-sand-mobile[^"]*)"/.exec(source)?.[1] ?? "";
    const splitColumn = /className="(flex flex-1 flex-col px-6[^"]*)"/.exec(source)?.[1] ?? "";
    const centered = /className="(flex min-h-full justify-center[^"]*)"/.exec(source)?.[1] ?? "";

    const sites = [
      [sandBar, "pt-[calc(var(--m1-safe-t)+20px)]", "the mobile sand bar"],
      [splitColumn, "pb-[calc(var(--m1-safe-b)+40px)]", "the split form column"],
      [centered, "pt-[calc(var(--m1-safe-t)+96px)]", "the centered column top"],
      [centered, "pb-[calc(var(--m1-safe-b)+64px)]", "the centered column bottom"]
    ] as const;

    const missing = sites
      .filter(([classes, token]) => !classes.includes(token))
      .map(([, token, name]) => `${name} (${AUTH}: ${token})`);

    expect(`the auth page is missing ${missing.join(", ") || "nothing"}`).toBe(
      "the auth page is missing nothing"
    );
  });
});
