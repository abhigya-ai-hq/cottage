import { StrictMode, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import {
  isAndroid,
  isIOS,
  isLinux,
  isMacOS,
  isTauri,
  isWindows,
  waitForPlatform
} from "@/utils/platform";
import { restoreChatTypographyAtLaunch } from "@/services/chatTypographyPreferences";
import {
  clearRetiredDesktopOAuthMarkers,
  isRetiredDesktopOAuthEntry
} from "@/services/desktopOAuthTransport";
import { resolveNativeAppOrigin } from "@/config/adoptNativeOrigin";
import { isDeviceApprovalEntry } from "@/m1/deviceApprovalEntry";
import { isSessionsEntry } from "@/m1/sessionsEntry";
import { isTeamInviteEntry } from "@/m1/team/teamInviteEntry";
import { M1_PROXY_URL, m1Enabled, m1ProxyReady } from "@/m1/config";
import { bootstrapNativeLegacyPins } from "@/m1/releaseTrust/nativeLegacy";
import { defaultInvoke } from "@/platform/invoke";
import { selectEntry } from "@/m1/entryPolicy";
import { createPlatform } from "@/platform/platform";
import { bootstrapTheme } from "./themeBootstrap";

// The document shell is bootstrap-safe without an inline script: settle the
// stored theme and browser chrome before any React work starts.
bootstrapTheme();

function showConfigurationError(): void {
  const root = document.getElementById("root");
  if (root) root.textContent = "Cottage configuration is invalid. Check the build environment.";
}

function render(Root: ComponentType): void {
  const rootElement = document.getElementById("root")!;
  if (rootElement.innerHTML) return;

  createRoot(rootElement).render(
    <StrictMode>
      <Root />
    </StrictMode>
  );
}

/** The M1 stylesheets. Every screen this entry renders is an M1 surface. */
async function loadM1Styles(): Promise<void> {
  await import("./index.css");
  await import("./m1/m1.css");
  await import("./m1/hljs.css");
}

// Initialize platform detection before rendering
async function initializeApp() {
  // Restore transcript typography before any asynchronous platform work so a
  // refreshed conversation does not briefly render with the default metrics.
  restoreChatTypographyAtLaunch();

  // Wait for platform detection to complete
  // This ensures all platform checks are correct from the first render
  await waitForPlatform();

  // Markers left by a pre-V2 hosted sign-in must not outlive that flow.
  clearRetiredDesktopOAuthMarkers();

  const decision = selectEntry({
    m1Enabled: m1Enabled(),
    proxyReady: m1ProxyReady(),
    retiredOAuth: isRetiredDesktopOAuthEntry(window.location),
    native: isTauri(),
    // Apple platforms use the Keychain; Windows Credential Manager, the Linux
    // Secret Service, and the Android Keystore back the other native targets.
    // Every supported target has a fail-closed store; a target without one
    // must not start a sign-in the user cannot finish.
    nativeSecureStorage: isMacOS() || isIOS() || isWindows() || isLinux() || isAndroid()
  });

  if (decision === "retired-oauth") {
    await loadM1Styles();
    const { DesktopSignInUpdateRequired } =
      await import("./components/DesktopSignInUpdateRequired");
    render(DesktopSignInUpdateRequired);
    return;
  }

  // Devices and sessions is also a pre-router entry: the M1 build renders
  // M1App without mounting a router. It reads the same-origin /api/auth
  // cookie and never accepts a bearer or a token from the URL.
  if (isSessionsEntry(window.location)) {
    await loadM1Styles();
    const [{ Sessions }, { ThemeProvider }] = await Promise.all([
      import("./m1/Sessions"),
      import("./contexts/ThemeContext")
    ]);
    render(() => (
      <ThemeProvider>
        <Sessions />
      </ThemeProvider>
    ));
    return;
  }

  // Device sign-in approval is a pre-router entry: the M1 build renders
  // M1App without mounting a router. It proves the same-origin /api/auth
  // cookie here before entry selection, and never auto-approves.
  if (isDeviceApprovalEntry(window.location)) {
    await loadM1Styles();
    const [{ DeviceApproval }, { ThemeProvider }] = await Promise.all([
      import("./m1/DeviceApproval"),
      import("./contexts/ThemeContext")
    ]);
    render(() => (
      <ThemeProvider>
        <DeviceApproval />
      </ThemeProvider>
    ));
    return;
  }

  // Team invitation links are a pre-router entry too. The token lives only in
  // the URL fragment, so it is read in the page and never sent as a query.
  if (isTeamInviteEntry(window.location) && (decision === "m1" || decision === "m1-native")) {
    await loadM1Styles();
    const invitePlatform = createPlatform();
    const storePlatform =
      invitePlatform.realm === "android"
        ? "android"
        : invitePlatform.realm === "ios"
          ? "ios"
          : null;

    if (decision === "m1-native") {
      const [
        { TeamInvite },
        { ThemeProvider },
        { createNativeAuthPort },
        { createNativeDeviceSignIn },
        { createNativePasswordSignIn },
        { createNativeOAuthSignIn },
        { createNativeBillingClient },
        { createDesktopBillingClient },
        { invoke },
        { openUrl }
      ] = await Promise.all([
        import("./m1/team/TeamInvite"),
        import("./contexts/ThemeContext"),
        import("./adapters/native/m1Session"),
        import("./adapters/native/m1DeviceSignIn"),
        import("./adapters/native/m1PasswordSignIn"),
        import("./adapters/native/m1OAuthSignIn"),
        import("./adapters/native/billing"),
        import("./adapters/native/desktopBilling"),
        import("@tauri-apps/api/core"),
        import("@tauri-apps/plugin-opener")
      ]);
      if (!(await resolveNativeAppOrigin((command) => invoke<string>(command)))) {
        showConfigurationError();
        return;
      }

      const billing =
        storePlatform !== null
          ? createNativeBillingClient({ platform: storePlatform })
          : createDesktopBillingClient();
      const auth = createNativeAuthPort(invoke);
      const nativeSignIn = createNativeDeviceSignIn(invoke, (url) => openUrl(url));
      const nativePassword = createNativePasswordSignIn(invoke);
      const nativeOAuth = createNativeOAuthSignIn(invoke);

      render(() => (
        <ThemeProvider>
          <TeamInvite
            auth={auth}
            team={billing.team ?? null}
            nativeSignIn={nativeSignIn}
            nativePassword={nativePassword}
            nativeOAuth={nativeOAuth}
          />
        </ThemeProvider>
      ));
      return;
    }

    const [{ TeamInvite }, { ThemeProvider }, { createWebBillingClient }] = await Promise.all([
      import("./m1/team/TeamInvite"),
      import("./contexts/ThemeContext"),
      import("./adapters/web/billing")
    ]);
    const billing = createWebBillingClient();
    render(() => (
      <ThemeProvider>
        <TeamInvite team={billing.team ?? null} />
      </ThemeProvider>
    ));
    return;
  }

  let App: ComponentType;

  // Detection has run, so the composition root can resolve the realm's ports
  // once and hand the same ones to every M1 entry point.
  const platform = createPlatform();

  if (decision === "m1") {
    await loadM1Styles();
    const [{ M1App }, { ThemeProvider }, { createWorkspaceAccessClient }] = await Promise.all([
      import("./m1/M1App"),
      import("./contexts/ThemeContext"),
      import("./m1/workspaceAccess")
    ]);
    const workspaceAccess = createWorkspaceAccessClient();
    App = () => (
      <ThemeProvider>
        <M1App
          ports={{
            file: platform.file,
            digestStorage: window.localStorage,
            workspaceAccess
          }}
        />
      </ThemeProvider>
    );
    render(App);
    return;
  }

  if (decision === "m1-native") {
    await loadM1Styles();
    const [
      { M1App },
      { ThemeProvider },
      { createNativeAuthPort },
      { createNativeDeviceSignIn },
      { createNativePasswordSignIn },
      { createNativeOAuthSignIn },
      { createNativePassFetch },
      { createNativeWorkspaceAccess },
      { createNativeDeviceCertClient },
      { createHttpPassSource },
      { invoke },
      { openUrl }
    ] = await Promise.all([
      import("./m1/M1App"),
      import("./contexts/ThemeContext"),
      import("./adapters/native/m1Session"),
      import("./adapters/native/m1DeviceSignIn"),
      import("./adapters/native/m1PasswordSignIn"),
      import("./adapters/native/m1OAuthSignIn"),
      import("./adapters/native/m1PassFetch"),
      import("./adapters/native/m1WorkspaceFetch"),
      import("./adapters/native/m1DeviceCert"),
      import("./m1/passSource"),
      import("@tauri-apps/api/core"),
      import("@tauri-apps/plugin-opener")
    ]);
    // The webview services and the Rust auth client must point at the same
    // deployment. Rust is authoritative: it is compiled with the service
    // origin, so adopt that origin before any module resolves a service URL.
    // A build-time `VITE_APP_ORIGIN` that differs is tolerated (a dev build
    // warns); only a missing or malformed origin fails closed.
    if (!(await resolveNativeAppOrigin((command) => invoke<string>(command)))) {
      showConfigurationError();
      return;
    }

    // Trusted app bootstrap: hand browser legacy core pins to the native
    // runtime and mark the import complete before any core admission can run.
    try {
      await bootstrapNativeLegacyPins({
        invoke: defaultInvoke,
        storage: window.localStorage,
        proxyUrl: M1_PROXY_URL
      });
    } catch {
      showConfigurationError();
      return;
    }

    const auth = createNativeAuthPort(invoke);
    const nativeSignIn = createNativeDeviceSignIn(invoke, (url) => openUrl(url));
    const nativePassword = createNativePasswordSignIn(invoke);
    // The Google handoff keeps its PKCE verifier in Rust; only the start URL
    // and the callback URL cross IPC.
    const nativeOAuth = createNativeOAuthSignIn(invoke);
    // Relay pass minting keeps the session token in Rust. The source only sees
    // a narrow fetch that can reach /api/relay/pass and its challenge.
    const passSource = createHttpPassSource({
      url: "/api/relay/pass",
      fetchImpl: createNativePassFetch(invoke)
    });
    // Workspace calls use the keychain bearer in Rust, not a browser cookie.
    // The session token never enters the webview; only status/body cross IPC.
    const workspaceAccess = createNativeWorkspaceAccess(invoke);
    // Fails closed until the shell command lands; never rebuild it per render.
    const deviceCert = createNativeDeviceCertClient(invoke);
    App = () => (
      <ThemeProvider>
        <M1App
          ports={{
            auth,
            passSource,
            workspaceAccess,
            file: platform.file,
            // The agent seeds the accepted trust pins before it starts. Pins
            // live in the webview's own storage, so the shell must hand it
            // over here; without it the agent refuses every start as
            // unreadable rather than re-pin silently.
            digestStorage: window.localStorage,
            deviceCert,
            // The status route is authenticated by the device signature, not
            // the session, so the same shell client forwards it without a
            // cookie. `devices` (list/remove) stays web-only.
            deviceStatus: deviceCert
          }}
          nativeSignIn={nativeSignIn}
          nativePassword={nativePassword}
          nativeOAuth={nativeOAuth}
        />
      </ThemeProvider>
    );
    render(App);
    return;
  }

  // Every remaining decision is fail-closed: this build cannot open a chat.
  await loadM1Styles();
  const [{ ThemeProvider }, { UnconfiguredShell }] = await Promise.all([
    import("./contexts/ThemeContext"),
    import("./components/UnconfiguredShell")
  ]);
  if (decision === "native-unsupported") {
    App = () => (
      <ThemeProvider>
        <UnconfiguredShell nativeAuthUnsupported />
      </ThemeProvider>
    );
  } else if (decision === "m1-proxy-error") {
    App = () => (
      <ThemeProvider>
        <UnconfiguredShell m1ProxyMissing />
      </ThemeProvider>
    );
  } else {
    App = () => (
      <ThemeProvider>
        <UnconfiguredShell />
      </ThemeProvider>
    );
  }
  render(App);
}

// Start the app. Never leave a blank window if startup fails before React mounts.
initializeApp().catch((error: unknown) => {
  console.error("Cottage startup failed", error);
  const root = document.getElementById("root");
  if (root && !root.innerHTML) {
    root.textContent = "Cottage could not start. Check the application logs.";
  }
});
