import AuthenticationServices
import Tauri
import UIKit

struct OpenAuthSessionArgs: Decodable {
  let url: String
}

struct WatchAuthSessionArgs: Decodable {
  let channel: Channel
}

/// Presents the sign-in page in an `ASWebAuthenticationSession`.
///
/// The session runs in a system-owned view controller with a real URL bar and
/// shares the Safari profile, so the user never sees an embedded WebView. It
/// intercepts the `ai.cottage.app` callback and sends it over a channel Rust
/// subscribed to, so the existing deep-link claim path stays the only way a
/// grant is spent and the URL never passes through the OS scheme router. No
/// second scheme is declared.
final class AuthSessionPlugin: Plugin, ASWebAuthenticationPresentationContextProviding {
  private var session: ASWebAuthenticationSession?
  /// Registered by Rust at start-up; the callback goes here, not to the OS.
  private var callbackChannel: Channel?

  @objc func openAuthSession(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(OpenAuthSessionArgs.self)
    guard let url = URL(string: args.url),
          url.scheme == "https",
          url.host != nil,
          url.user == nil,
          url.password == nil
    else {
      invoke.reject("invalid-url", code: "invalid-url")
      return
    }

    // The session and its presentation context are main-thread objects.
    DispatchQueue.main.async {
      self.present(url, invoke)
    }
  }

  @objc func watchAuthSession(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(WatchAuthSessionArgs.self)
    callbackChannel = args.channel
    invoke.resolve()
  }

  /// Hands the captured callback to Rust. A missing channel is a wiring fault,
  /// so the URL is dropped instead of being reopened through the scheme router.
  private func deliver(_ callbackURL: URL) {
    guard let channel = callbackChannel else {
      NSLog("Cottage auth session has no callback channel; dropping the callback")
      return
    }
    do {
      try channel.send(callbackURL.absoluteString)
    } catch {
      NSLog("Cottage auth session could not send the callback: %@", error.localizedDescription)
    }
  }

  private func present(_ url: URL, _ invoke: Invoke) {
    // A sheet with no real window would report `start()` success and then never
    // appear, leaving the flow waiting for a callback that cannot arrive.
    guard anchorWindow() != nil else {
      invoke.reject("unavailable", code: "unavailable")
      return
    }
    let session = ASWebAuthenticationSession(
      url: url,
      callbackURLScheme: "ai.cottage.app"
    ) { [weak self] callbackURL, error in
      self?.session = nil
      guard let callbackURL = callbackURL else {
        if let error = error {
          NSLog("Cottage auth session ended without a callback: %@", error.localizedDescription)
        }
        return
      }
      self?.deliver(callbackURL)
    }
    session.presentationContextProvider = self
    // Share the browser profile: an ephemeral session would look like a fresh
    // sign-in every time, which is the problem this surface exists to solve.
    session.prefersEphemeralWebBrowserSession = false
    self.session = session

    if session.start() {
      invoke.resolve()
    } else {
      self.session = nil
      invoke.reject("unavailable", code: "unavailable")
    }
  }

  func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
    anchorWindow() ?? ASPresentationAnchor()
  }

  /// The key window when there is one, otherwise any window the app owns.
  private func anchorWindow() -> UIWindow? {
    let windows = UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap { $0.windows }
    return windows.first(where: { $0.isKeyWindow }) ?? windows.first
  }
}

@_cdecl("init_plugin_auth_session")
public func initPlugin() -> Plugin {
  AuthSessionPlugin()
}
