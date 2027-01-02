use tauri::Emitter;
use tauri::Manager;
use tauri_plugin_deep_link::DeepLinkExt;

#[cfg(any(desktop, target_os = "android"))]
mod aec;
#[cfg(any(desktop, mobile))]
mod agent;
#[cfg(target_os = "android")]
mod android_assets;
#[cfg(any(test, target_os = "android"))]
mod android_barge;
#[cfg(target_os = "android")]
mod android_save;
#[cfg(any(desktop, target_os = "android"))]
mod android_tts;
#[cfg(desktop)]
mod billing_checkout;
// One call's audio between the recorder and the decoder. Compiles everywhere so
// the queue's rules are covered by host tests; on a desktop shell nothing but
// those tests reaches it.
#[cfg_attr(not(any(test, target_os = "android")), allow(dead_code))]
mod call_audio;
mod connectors;
mod core_proxy;
#[cfg(desktop)]
mod desktop_app_profile;
mod device_identity;
#[cfg(any(desktop, target_os = "android"))]
mod dictation;
#[cfg(any(desktop, target_os = "ios", target_os = "android"))]
mod export_save;
#[cfg(target_os = "ios")]
mod ios_webview_background;
mod m1_auth;
mod oauth_loopback;
mod onnxruntime;
mod path_policy;
mod pdf_extractor;
mod pdf_ocr;
#[cfg(target_os = "android")]
mod phone_call;
mod push;
#[cfg_attr(not(test), allow(dead_code))]
mod release_config;
#[cfg(any(desktop, target_os = "android"))]
mod sample_tap;
#[cfg(target_os = "ios")]
mod share_export;
#[cfg(target_os = "ios")]
mod storekit_experiment;
// The TLS backend every host-side client that reaches the proxy shares.
mod tls;
// The bundled voice is compiled for every shell that ships it: desktop reads it
// from the resource directory, Android from the APK's assets.
#[cfg(any(desktop, target_os = "android"))]
mod tts;
mod word_extractor;

/// Android's TLS verifier needs the JVM and app context before the first
/// reqwest call. MainActivity calls this immediately after Tauri starts.
#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_ai_cottage_app_MainActivity_initRustlsPlatformVerifier(
    mut env: jni::JNIEnv<'_>,
    _this: jni::objects::JObject<'_>,
    context: jni::objects::JObject<'_>,
) {
    if let Err(error) = rustls_platform_verifier::android::init_with_env(&mut env, context) {
        log::error!("Could not initialize the Android TLS verifier: {error}");
    }
}

/// Refresh the connectors once, at launch.
///
/// The local rebuild is synchronous so the first snapshot is immediate. The
/// renewal pass is network work, so it runs in the background and the next
/// snapshot sees the result.
///
/// A vault that cannot be read must not abort launch: the client still works,
/// and connector tools stay empty until the next refresh.
fn refresh_connectors(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<connectors::state::ConnectorState>() else {
        return;
    };
    if let Err(error) = state.refresh() {
        log::warn!("Could not refresh connectors at startup: {error}");
    }

    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(state) = app.try_state::<connectors::state::ConnectorState>() else {
            return;
        };
        if let Err(error) = state.refresh_online().await {
            log::warn!("Could not renew connectors at startup: {error}");
        }
    });
}

#[cfg(desktop)]
pub(crate) fn reveal_main_window(app_handle: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    if let Err(error) = app_handle.show() {
        log::warn!("Failed to unhide Cottage: {error}");
    }

    let Some(window) = app_handle.get_webview_window("main") else {
        log::warn!("Cannot reveal Cottage because the main window is unavailable");
        return;
    };

    if let Err(error) = window.unminimize() {
        log::warn!("Failed to unminimize the main window: {error}");
    }
    if let Err(error) = window.show() {
        log::warn!("Failed to show the main window: {error}");
    }
    if let Err(error) = window.set_focus() {
        log::warn!("Failed to focus the main window: {error}");
    }
}

/// Tracks whether the Windows WebView2 surface was hidden with its window.
///
/// Windows reports a minimize as a zero-sized client area and a restore as a
/// resize back to a non-zero one. WebView2 is a child window and does not get
/// the parent's minimize or restore messages, so its controller has to be
/// hidden and shown by hand; otherwise it can resume with a stale surface that
/// stays blank until the next repaint.
#[cfg(any(target_os = "windows", test))]
#[derive(Default)]
struct MinimizedWebviewVisibility {
    hidden: std::cell::Cell<bool>,
}

#[cfg(any(target_os = "windows", test))]
impl MinimizedWebviewVisibility {
    /// Returns the visibility to apply for a new client size, if this resize
    /// crossed the minimize or restore boundary.
    fn apply_resize(&self, width: u32, height: u32) -> Option<bool> {
        let minimized = width == 0 || height == 0;
        if minimized == self.hidden.get() {
            return None;
        }
        self.hidden.set(minimized);
        Some(!minimized)
    }
}

#[cfg(target_os = "windows")]
fn keep_webview2_painted_on_restore<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    let window_for_events = window.clone();
    let visibility = MinimizedWebviewVisibility::default();
    window.on_window_event(move |event| {
        let tauri::WindowEvent::Resized(size) = event else {
            return;
        };
        let Some(visible) = visibility.apply_resize(size.width, size.height) else {
            return;
        };
        if let Err(error) = window_for_events.with_webview(move |webview| {
            // SAFETY: `with_webview` runs on the main thread while the window
            // owns the controller, and SetIsVisible only touches that controller.
            if let Err(error) = unsafe { webview.controller().SetIsVisible(visible) } {
                log::warn!("Failed to set WebView2 visibility to {visible}: {error}");
            }
        }) {
            log::warn!("Failed to reach the WebView2 controller: {error}");
        }
    });
}

/// Stable error for anything other than the supported appearance names.
#[cfg(desktop)]
const UNSUPPORTED_WINDOW_THEME: &str = "unsupported-theme";

/// Sets the native appearance from the renderer's light/dark/system model.
/// macOS and Linux apply the choice app-wide; Windows applies it to the main
/// window. The renderer calls this from the chrome port whenever the chosen
/// theme changes; `system` follows the OS appearance.
#[cfg(desktop)]
#[tauri::command]
fn m1_set_window_theme(app: tauri::AppHandle, theme: String) -> Result<(), String> {
    let theme = match theme.as_str() {
        "light" => Some(tauri::Theme::Light),
        "dark" => Some(tauri::Theme::Dark),
        "system" => None,
        _ => return Err(UNSUPPORTED_WINDOW_THEME.into()),
    };

    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "main-window-unavailable".to_string())?;

    window.set_theme(theme).map_err(|error| {
        log::warn!("Failed to set the app theme: {error}");
        "theme-failed".to_string()
    })
}

#[cfg(target_os = "macos")]
fn enable_main_window_frame_autosave(app_handle: &tauri::AppHandle) {
    use objc2_app_kit::NSWindow;
    use objc2_foundation::NSString;

    let Some(window) = app_handle.get_webview_window("main") else {
        log::warn!("Cannot enable frame autosave because the main window is unavailable");
        return;
    };

    let ns_window = match window.ns_window() {
        Ok(ns_window) => ns_window.cast::<NSWindow>(),
        Err(error) => {
            log::warn!("Failed to access the native main window: {error}");
            return;
        }
    };

    // SAFETY: Tauri returns the live NSWindow backing this WebviewWindow. This
    // setup callback runs on the macOS main thread and the pointer is used only
    // for the duration of this call.
    let Some(ns_window) = (unsafe { ns_window.as_ref() }) else {
        log::warn!("Cannot enable frame autosave because the native main window is null");
        return;
    };

    let autosave_name = NSString::from_str("CottageMainWindow");
    if !ns_window.setFrameUsingName(&autosave_name) {
        ns_window.center();
    }
    if !ns_window.setFrameAutosaveName(&autosave_name) {
        log::warn!("AppKit rejected the main window frame autosave name");
    }
}

/// The macOS application menu carries the standard app, file, edit and window
/// actions. Windows/Linux render menus as an in-window bar, so they get no menu
/// at all.
#[cfg(target_os = "macos")]
fn install_macos_menu(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{MenuBuilder, SubmenuBuilder};

    let handle = app.handle();

    let app_submenu = SubmenuBuilder::new(handle, &app.package_info().name)
        .about(None)
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;

    // The predefined items keep their native selectors and key equivalents
    // (Cmd+W, Cmd+M); only the labels are pinned so they match the platform.
    // Close is intercepted in setup: it hides the single window rather than
    // destroying it, so the Dock icon can bring it back.
    let file_submenu = SubmenuBuilder::new(handle, "File")
        .close_window_with_text("Close")
        .build()?;

    let edit_submenu = SubmenuBuilder::new(handle, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .separator()
        .select_all()
        .build()?;

    let window_submenu = SubmenuBuilder::new(handle, "Window")
        .minimize_with_text("Minimize")
        .maximize_with_text("Zoom")
        .separator()
        .fullscreen()
        .build()?;

    let menu = MenuBuilder::new(handle)
        .items(&[&app_submenu, &file_submenu, &edit_submenu, &window_submenu])
        .build()?;

    app.set_menu(menu)?;
    // Registering the submenu as NSApp.windowsMenu lets macOS place it where
    // the system expects and add its own window-switching items.
    window_submenu.set_as_windows_menu_for_nsapp()?;
    log::info!("Installed the macOS application menu");
    Ok(())
}

/// macOS closes a window, not the app. The app owns a single window and cannot
/// recreate it, so a real close would leave the Dock icon unable to bring the
/// app back. Intercept the close, hide the window, and let Reopen (Dock click)
/// show it again through `reveal_main_window`.
#[cfg(target_os = "macos")]
fn keep_main_window_on_close<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    let window_to_hide = window.clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            // Hiding a full-screen window would leave its Space empty, so leave
            // full screen first. A failed exit still hides the window.
            match window_to_hide.is_fullscreen() {
                Ok(true) => {
                    if let Err(error) = window_to_hide.set_fullscreen(false) {
                        log::warn!("Failed to leave full screen before hiding: {error}");
                    }
                }
                Ok(false) => {}
                Err(error) => {
                    log::warn!("Failed to read the full-screen state before hiding: {error}");
                }
            }
            if let Err(error) = window_to_hide.hide() {
                log::warn!("Failed to hide the main window on close: {error}");
            }
        }
    });
}

#[cfg(desktop)]
fn handle_desktop_run_event(app_handle: &tauri::AppHandle, event: tauri::RunEvent) {
    if matches!(&event, tauri::RunEvent::Ready) {
        reveal_main_window(app_handle);
        return;
    }

    // Every session is in-process, so exit is the only cleanup point: abort
    // the runs and drop the map before the process goes away.
    if matches!(
        &event,
        tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
    ) {
        agent::runtime::abort_all_blocking(app_handle);
        return;
    }

    #[cfg(target_os = "macos")]
    if matches!(&event, tauri::RunEvent::Reopen { .. }) {
        reveal_main_window(app_handle);
    }
}

/// Mobile lifecycle cleanup.
///
/// Neither phone shell has a quit that returns from the event loop, so Tauri's
/// run callback is the only hook the process gets. Android reports `Exit` when
/// it destroys the activity, so cleanup runs there. iOS does not deliver it in
/// practice: the system terminates the process without returning to the loop,
/// making this hook unreachable on that shell. A force quit, a crash or the
/// system reclaiming a suspended app runs no cleanup on either platform, which
/// is why the idle sweeper also bounds a session's life.
#[cfg(not(desktop))]
fn handle_mobile_run_event(app_handle: &tauri::AppHandle, event: tauri::RunEvent) {
    if matches!(
        &event,
        tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
    ) {
        agent::runtime::abort_all_blocking(app_handle);
    }
}

// This handles incoming deep links.
//
// Every mobile delivery path lands here: the deep-link `on_open_url` handlers
// and the auth-session callback. The gate runs the full callback parser rather
// than a scheme check, because Android delivers the verified https App Link
// and the desktop/iOS custom scheme through the same event.
fn accepts_deep_link(url: &str) -> bool {
    m1_auth::is_oauth_callback_url(url) || push::parse_conversation_deep_link(url).is_some()
}

pub(crate) fn handle_deep_link_event(url: &str, app: &tauri::AppHandle) {
    if let Some(target) = push::parse_conversation_deep_link(url) {
        log::info!("[Deep Link] Received chat link");
        #[cfg(desktop)]
        reveal_main_window(app);
        if let Some(state) = app.try_state::<push::PushState>() {
            state.note_launch_target(&target.conversation_id);
        }
        match app.emit_to("main", "deep-link-received", url.to_string()) {
            Ok(_) => log::info!("[Deep Link] Event emitted successfully"),
            Err(e) => log::error!("[Deep Link] Failed to emit event: {e}"),
        }
        return;
    }
    if !accepts_deep_link(url) {
        log::warn!("[Deep Link] Ignoring non-callback link");
        return;
    }
    // OAuth callbacks carry bearer tokens in the query string, so never log the raw URL.
    log::info!("[Deep Link] Received callback");
    #[cfg(desktop)]
    reveal_main_window(app);
    // Forward the URL to the frontend
    if let Some(state) = app.try_state::<m1_auth::M1AuthState>() {
        state.note_callback(url);
    }
    match app.emit_to("main", "deep-link-received", url.to_string()) {
        Ok(_) => log::info!("[Deep Link] Event emitted successfully"),
        Err(e) => log::error!("[Deep Link] Failed to emit event: {e}"),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(desktop)]
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            // argv can contain a custom-scheme callback URL with OAuth bearer tokens.
            log::info!("Single instance detected for {}", app.package_info().name);
            reveal_main_window(app);
        }))
        .plugin(tauri_plugin_log::Builder::default().level(log::LevelFilter::Info).build())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_auth_session::init(
            |app: &tauri::AppHandle<tauri::Wry>, url: &str| handle_deep_link_event(url, app),
        ))
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(m1_auth::M1AuthState::new())
        .manage(push::PushState::new())
        .manage(dictation::DictationState::default())
        .manage(tts::SpeechState::default())
        .manage(connectors::state::ConnectorState::new())
        .manage(connectors::commands::ConnectorAttempts::new())
        .invoke_handler(tauri::generate_handler![
            device_identity::device_identity,
            connectors::commands::connectors_api_key,
            connectors::commands::connectors_begin,
            connectors::commands::connectors_catalog,
            connectors::commands::connectors_cancel,
            connectors::commands::connectors_complete,
            connectors::commands::connectors_disconnect,
            connectors::commands::connectors_list,
            connectors::commands::connectors_open,
            m1_auth::m1_device_begin,
            m1_auth::m1_device_wait,
            m1_auth::m1_device_cancel,
            m1_auth::m1_oauth_begin,
            m1_auth::m1_oauth_claim,
            m1_auth::m1_oauth_cancel,
            m1_auth::m1_oauth_open,
            m1_auth::m1_oauth_launch_callback,
            m1_auth::m1_auth_begin_attempt,
            m1_auth::m1_password_sign_in,
            m1_auth::m1_password_sign_up,
            m1_auth::m1_password_request_reset,
            m1_auth::m1_password_resend_verification,
            m1_auth::m1_session,
            m1_auth::m1_token,
            m1_auth::m1_control_token,
            m1_auth::m1_sign_out,
            m1_auth::m1_pass_fetch,
            m1_auth::m1_workspace_fetch,
            m1_auth::m1_billing_overview,
            m1_auth::m1_billing_checkout,
            m1_auth::m1_billing_store_link,
            m1_auth::m1_billing_team_request,
            m1_auth::m1_feedback_submit,
            m1_auth::m1_device_sessions,
            m1_auth::m1_device_sessions_revoke,
            m1_auth::m1_device_cert,
            m1_auth::m1_device_status,
            m1_auth::m1_web_origin,
            pdf_extractor::extract_document_content,
            export_save::save_export,
            android_tts::tts_speak,
            android_tts::tts_stop,
            android_tts::tts_status,
            billing_checkout::m1_billing_open_checkout,
            m1_set_window_theme,
            dictation::dictation_status,
            dictation::dictation_start,
            dictation::dictation_stop,
            dictation::dictation_cancel,
            dictation::dictation_stream_start,
            dictation::dictation_stream_stop,
            dictation::dictation_stream_cancel,
            dictation::dictation_live_start,
            dictation::dictation_live_stop,
            dictation::dictation_live_pause,
            dictation::dictation_live_resume,
            dictation::speech_speak_interruptible,
            dictation::speech_open_interruptible,
            dictation::speech_close_interruptible,
            tts::speech_available,
            tts::speech_prewarm,
            tts::speech_speak,
            tts::speech_stop,
            tts::speech_open,
            tts::speech_push,
            tts::speech_close,
            agent::runtime::agent_set_device_tools,
            path_policy::open_external_path,
            path_policy::reveal_item,
            path_policy::open_picked_uri,
            agent::runtime::agent_pick_workspace_root,
            agent::runtime::agent_start,
            agent::runtime::agent_prompt,
            agent::runtime::agent_cancel,
            agent::runtime::agent_stop,
            agent::runtime::agent_status,
            agent::runtime::agent_consent,
            agent::runtime::agent_permission_reply,
            agent::runtime::agent_grants,
            agent::runtime::agent_grant_add,
            agent::runtime::agent_grant_remove,
            agent::runtime::agent_grants_clear,
            agent::runtime::agent_local_bash_get,
            agent::runtime::agent_local_bash_set,
            agent::runtime::agent_web_search_get,
            agent::runtime::agent_web_search_set,
            agent::runtime::agent_permission_mode_get,
            agent::runtime::agent_permission_mode_set,
            agent::runtime::agent_seed_pin,
            agent::runtime::release_floor_admit,
            agent::runtime::agent_import_legacy_pins,
            agent::runtime::agent_legacy_import_complete,
            agent::runtime::agent_workspace_entries,
            agent::runtime::agent_workspace_preview,
            agent::runtime::agent_workspace_read,
            agent::runtime::agent_remote_hosts,
            agent::runtime::agent_remote_add_host,
            agent::runtime::agent_remote_setup_host,
            agent::runtime::agent_remote_connect,
            agent::runtime::agent_remote_disconnect,
            agent::runtime::agent_remote_fs_list,
            agent::runtime::agent_remote_browse,
            agent::runtime::agent_remote_prompt,
            agent::runtime::agent_remote_cancel,
            agent::runtime::agent_remote_permission_reply,
            agent::runtime::agent_remote_rules,
            agent::runtime::agent_remote_rule_add,
            agent::runtime::agent_remote_rule_revoke,
            agent::runtime::agent_remote_stop,
            agent::control::commands::control_configure,
            agent::control::commands::control_update_token,
            agent::control::commands::control_identity,
            agent::control::commands::control_connect,
            agent::control::commands::control_disconnect,
            agent::control::commands::control_status,
            agent::control::commands::control_request,
            agent::control::commands::control_get_peer_key,
            agent::control::commands::control_set_peer_keys,
            push::push_request_permission,
            push::push_get_token,
            push::push_set_foreground,
            push::push_handle_notification,
            push::push_take_launch_target,
        ])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            enable_main_window_frame_autosave(app.handle());

            // Load the saved shell setting before any session can be created.
            agent::bash_settings::set_preference(agent::bash_settings::load(app.handle()));
            // Load the saved web search setting before any session exists.
            agent::web::settings::set_preference(agent::web::settings::load(app.handle()));

            // The agent needs the app handle for app-data paths, Tauri events,
            // and the native auth service, so it is managed here.
            app.manage(agent::AgentState::new(app.handle().clone()));

            // The control service owns the relay link and encrypted sessions.
            app.manage(agent::control::ControlService::new(app.handle()));
            agent::control::host_local::install(app.handle());
            #[cfg(desktop)]
            agent::control::host_ssh::install(app.handle());
            m1_auth::install_control_token_provider(app.handle());

            // A saved account becomes a connector before the first session.
            refresh_connectors(app.handle());

            // Set up the deep link handler
            // Use a cloned handle with 'static lifetime
            let app_handle = app.handle().clone();
            // Register the deep link handler
            app.deep_link().on_open_url(move |event| {
                if let Some(url) = event.urls().first() {
                    // Use the cloned app_handle
                    handle_deep_link_event(url.as_ref(), &app_handle);
                }
            });
            // Optionally register the scheme at runtime
            let callback_scheme = desktop_app_profile::CALLBACK_SCHEME;
            if let Err(e) = app.deep_link().register(callback_scheme) {
                log::error!("[Deep Link] Failed to register scheme: {e}");
            }
            // Windows startup diagnostic: confirm the OS has our custom scheme
            // pointed at the running exe. Most "OAuth callback does nothing"
            // reports trace back to a missing/stale
            // HKCU\Software\Classes\ai.cottage.app key (no installer run, a
            // deleted dev build, or a stale path), so log it once at startup.
            #[cfg(target_os = "windows")]
            match app.deep_link().is_registered(callback_scheme) {
                Ok(true) => log::info!("[Deep Link] scheme '{callback_scheme}' is registered"),
                Ok(false) => log::warn!(
                    "[Deep Link] scheme '{callback_scheme}' is NOT registered; OAuth deep links will not reach the app"
                ),
                Err(e) => log::error!("[Deep Link] is_registered check failed: {e}"),
            }

            #[cfg(target_os = "macos")]
            install_macos_menu(app)?;

            #[cfg(target_os = "macos")]
            if let Some(window) = app.get_webview_window("main") {
                keep_main_window_on_close(&window);
            }

            #[cfg(target_os = "windows")]
            if let Some(window) = app.get_webview_window("main") {
                keep_webview2_painted_on_restore(&window);
            }

            Ok(())
        });

    // Mobile (iOS and Android) configuration
    #[cfg(not(desktop))]
    let mut builder = tauri::Builder::default()
        .plugin(
            tauri_plugin_log::Builder::default()
                .level(log::LevelFilter::Info)
                .build(),
        )
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_auth_session::init(
            |app: &tauri::AppHandle<tauri::Wry>, url: &str| handle_deep_link_event(url, app),
        ))
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_fs::init())
        .manage(m1_auth::M1AuthState::new())
        .manage(push::PushState::new())
        .manage(connectors::state::ConnectorState::new())
        .manage(connectors::commands::ConnectorAttempts::new());

    // Only add the Apple Sign In plugin on iOS
    #[cfg(all(not(desktop), target_os = "ios"))]
    {
        builder = builder
            .plugin(tauri_plugin_sign_in_with_apple::init())
            .plugin(tauri_plugin_iap::init())
            .plugin(tauri_plugin_dictation::init())
            .plugin(tauri_plugin_ios_speech::init())
            .plugin(tauri_plugin_device_actions::init());
    }

    // Android-specific configuration
    #[cfg(all(not(desktop), target_os = "android"))]
    let app = builder
        .manage(tts::SpeechState::default())
        .manage(dictation::DictationState::default())
        .plugin(tauri_plugin_dictation::init())
        .plugin(tauri_plugin_phone_call::init())
        .plugin(tauri_plugin_android_signin::init())
        .plugin(tauri_plugin_device_actions::init())
        .plugin(tauri_plugin_android_token_store::init())
        .plugin(tauri_plugin_android_save::init())
        .plugin(tauri_plugin_android_picker::init())
        .plugin(tauri_plugin_android_tts::init())
        .plugin(tauri_plugin_android_iap::init())
        .invoke_handler(tauri::generate_handler![
            path_policy::pick_document_uri,
            path_policy::open_external_path,
            path_policy::reveal_item,
            path_policy::open_picked_uri,
            device_identity::device_identity,
            android_save::save_export,
            android_tts::tts_speak,
            android_tts::tts_stop,
            android_tts::tts_status,
            dictation::speech_speak_interruptible,
            dictation::speech_open_interruptible,
            dictation::speech_close_interruptible,
            tts::speech_available,
            tts::speech_prewarm,
            tts::speech_speak,
            tts::speech_stop,
            tts::speech_open,
            tts::speech_push,
            tts::speech_close,
            pdf_extractor::extract_document_content,
            connectors::commands::connectors_api_key,
            connectors::commands::connectors_begin,
            connectors::commands::connectors_catalog,
            connectors::commands::connectors_cancel,
            connectors::commands::connectors_complete,
            connectors::commands::connectors_disconnect,
            connectors::commands::connectors_list,
            connectors::commands::connectors_open,
            m1_auth::m1_device_begin,
            m1_auth::m1_device_wait,
            m1_auth::m1_device_cancel,
            m1_auth::m1_oauth_begin,
            m1_auth::m1_oauth_claim,
            m1_auth::m1_oauth_cancel,
            m1_auth::m1_oauth_open,
            m1_auth::m1_oauth_launch_callback,
            m1_auth::m1_auth_begin_attempt,
            m1_auth::m1_password_sign_in,
            m1_auth::m1_password_sign_up,
            m1_auth::m1_password_request_reset,
            m1_auth::m1_password_resend_verification,
            m1_auth::m1_session,
            m1_auth::m1_token,
            m1_auth::m1_control_token,
            m1_auth::m1_sign_out,
            m1_auth::m1_pass_fetch,
            m1_auth::m1_workspace_fetch,
            m1_auth::m1_billing_overview,
            m1_auth::m1_billing_checkout,
            m1_auth::m1_billing_store_link,
            m1_auth::m1_billing_team_request,
            m1_auth::m1_feedback_submit,
            m1_auth::m1_device_sessions,
            m1_auth::m1_device_sessions_revoke,
            m1_auth::m1_device_cert,
            m1_auth::m1_device_status,
            m1_auth::m1_web_origin,
            agent::runtime::agent_set_device_tools,
            agent::runtime::agent_pick_workspace_root,
            agent::runtime::agent_start,
            agent::runtime::agent_prompt,
            agent::runtime::agent_cancel,
            agent::runtime::agent_stop,
            agent::runtime::agent_status,
            agent::runtime::agent_consent,
            agent::runtime::agent_permission_reply,
            agent::runtime::agent_grants,
            agent::runtime::agent_grant_add,
            agent::runtime::agent_grant_remove,
            agent::runtime::agent_grants_clear,
            agent::runtime::agent_local_bash_get,
            agent::runtime::agent_local_bash_set,
            agent::runtime::agent_web_search_get,
            agent::runtime::agent_web_search_set,
            agent::runtime::agent_permission_mode_get,
            agent::runtime::agent_permission_mode_set,
            agent::runtime::agent_seed_pin,
            agent::runtime::release_floor_admit,
            agent::runtime::agent_import_legacy_pins,
            agent::runtime::agent_legacy_import_complete,
            agent::runtime::agent_workspace_entries,
            agent::runtime::agent_workspace_preview,
            agent::runtime::agent_workspace_read,
            agent::control::commands::control_configure,
            agent::control::commands::control_update_token,
            agent::control::commands::control_identity,
            agent::control::commands::control_connect,
            agent::control::commands::control_disconnect,
            agent::control::commands::control_status,
            agent::control::commands::control_request,
            agent::control::commands::control_get_peer_key,
            agent::control::commands::control_set_peer_keys,
            push::push_request_permission,
            push::push_get_token,
            push::push_set_foreground,
            push::push_handle_notification,
            push::push_take_launch_target,
        ])
        .setup(|app| {
            // The call's recorder thread reaches the decoder through the bridge,
            // and the notification's Hang up has to end a mode whose webview
            // may be suspended, so the handle lives in Rust too.
            phone_call::install(app.handle().clone());
            android_barge::install(app.handle().clone());

            // Load the saved shell setting before any session can be created.
            agent::bash_settings::set_preference(agent::bash_settings::load(app.handle()));
            // Load the saved web search setting before any session exists.
            agent::web::settings::set_preference(agent::web::settings::load(app.handle()));

            // The agent needs the app handle for app-data paths, Tauri events,
            // and the native auth service, so it is managed here.
            app.manage(agent::AgentState::new(app.handle().clone()));

            // The control service owns the relay link and encrypted sessions.
            app.manage(agent::control::ControlService::new(app.handle()));
            agent::control::host_local::install(app.handle());
            #[cfg(desktop)]
            agent::control::host_ssh::install(app.handle());
            m1_auth::install_control_token_provider(app.handle());

            // A saved account becomes a connector before the first session.
            refresh_connectors(app.handle());

            // Set up the deep link handler for mobile
            let app_handle = app.handle().clone();

            // Register deep link handler - note that iOS does not support runtime registration
            // but the handler for incoming URLs still works
            app.deep_link().on_open_url(move |event| {
                if let Some(url) = event.urls().first() {
                    handle_deep_link_event(url.as_ref(), &app_handle);
                }
            });

            Ok(())
        });

    // iOS-specific configuration
    #[cfg(all(not(desktop), target_os = "ios"))]
    let app = builder
        .on_page_load(ios_webview_background::on_page_load)
        .invoke_handler(tauri::generate_handler![
            device_identity::device_identity,
            storekit_experiment::storekit_experiment_enabled,
            share_export::share_export,
            pdf_extractor::extract_document_content,
            connectors::commands::connectors_api_key,
            connectors::commands::connectors_begin,
            connectors::commands::connectors_catalog,
            connectors::commands::connectors_cancel,
            connectors::commands::connectors_complete,
            connectors::commands::connectors_disconnect,
            connectors::commands::connectors_list,
            connectors::commands::connectors_open,
            m1_auth::m1_device_begin,
            m1_auth::m1_device_wait,
            m1_auth::m1_device_cancel,
            m1_auth::m1_oauth_begin,
            m1_auth::m1_oauth_claim,
            m1_auth::m1_oauth_cancel,
            m1_auth::m1_oauth_open,
            m1_auth::m1_oauth_launch_callback,
            m1_auth::m1_auth_begin_attempt,
            m1_auth::m1_password_sign_in,
            m1_auth::m1_password_sign_up,
            m1_auth::m1_password_request_reset,
            m1_auth::m1_password_resend_verification,
            m1_auth::m1_session,
            m1_auth::m1_token,
            m1_auth::m1_control_token,
            m1_auth::m1_sign_out,
            m1_auth::m1_pass_fetch,
            m1_auth::m1_workspace_fetch,
            m1_auth::m1_billing_overview,
            m1_auth::m1_billing_checkout,
            m1_auth::m1_billing_store_link,
            m1_auth::m1_billing_team_request,
            m1_auth::m1_feedback_submit,
            m1_auth::m1_device_sessions,
            m1_auth::m1_device_sessions_revoke,
            m1_auth::m1_device_cert,
            m1_auth::m1_device_status,
            m1_auth::m1_web_origin,
            agent::runtime::agent_set_device_tools,
            path_policy::open_external_path,
            path_policy::reveal_item,
            path_policy::open_picked_uri,
            agent::runtime::agent_pick_workspace_root,
            agent::runtime::agent_start,
            agent::runtime::agent_prompt,
            agent::runtime::agent_cancel,
            agent::runtime::agent_stop,
            agent::runtime::agent_status,
            agent::runtime::agent_consent,
            agent::runtime::agent_permission_reply,
            agent::runtime::agent_grants,
            agent::runtime::agent_grant_add,
            agent::runtime::agent_grant_remove,
            agent::runtime::agent_grants_clear,
            agent::runtime::agent_local_bash_get,
            agent::runtime::agent_local_bash_set,
            agent::runtime::agent_web_search_get,
            agent::runtime::agent_web_search_set,
            agent::runtime::agent_permission_mode_get,
            agent::runtime::agent_permission_mode_set,
            agent::runtime::agent_seed_pin,
            agent::runtime::release_floor_admit,
            agent::runtime::agent_import_legacy_pins,
            agent::runtime::agent_legacy_import_complete,
            agent::runtime::agent_workspace_entries,
            agent::runtime::agent_workspace_preview,
            agent::runtime::agent_workspace_read,
            agent::control::commands::control_configure,
            agent::control::commands::control_update_token,
            agent::control::commands::control_identity,
            agent::control::commands::control_connect,
            agent::control::commands::control_disconnect,
            agent::control::commands::control_status,
            agent::control::commands::control_request,
            agent::control::commands::control_get_peer_key,
            agent::control::commands::control_set_peer_keys,
            push::push_request_permission,
            push::push_get_token,
            push::push_set_foreground,
            push::push_handle_notification,
            push::push_take_launch_target,
        ])
        .setup(|app| {
            // A kill cannot run cleanup; remove any old share files at launch.
            share_export::sweep_share_cache(app.handle());

            // Load the saved shell setting before any session can be created.
            agent::bash_settings::set_preference(agent::bash_settings::load(app.handle()));
            // Load the saved web search setting before any session exists.
            agent::web::settings::set_preference(agent::web::settings::load(app.handle()));

            // The agent needs the app handle for app-data paths, Tauri events,
            // and the native auth service, so it is managed here.
            app.manage(agent::AgentState::new(app.handle().clone()));

            // The control service owns the relay link and encrypted sessions.
            app.manage(agent::control::ControlService::new(app.handle()));
            agent::control::host_local::install(app.handle());
            #[cfg(desktop)]
            agent::control::host_ssh::install(app.handle());
            m1_auth::install_control_token_provider(app.handle());

            // A saved account becomes a connector before the first session.
            refresh_connectors(app.handle());

            // Set up the deep link handler for mobile
            let app_handle = app.handle().clone();

            // Register deep link handler - note that iOS does not support runtime registration
            // but the handler for incoming URLs still works
            app.deep_link().on_open_url(move |event| {
                if let Some(url) = event.urls().first() {
                    handle_deep_link_event(url.as_ref(), &app_handle);
                }
            });

            Ok(())
        });

    #[cfg(desktop)]
    app.build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(handle_desktop_run_event);

    #[cfg(not(desktop))]
    app.build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(handle_mobile_run_event);
}

#[cfg(test)]
mod webview_surface_tests {
    use super::MinimizedWebviewVisibility;

    #[test]
    fn minimize_hides_the_webview_and_restore_shows_it() {
        let visibility = MinimizedWebviewVisibility::default();
        assert_eq!(visibility.apply_resize(1200, 800), None);
        assert_eq!(visibility.apply_resize(0, 0), Some(false));
        assert_eq!(visibility.apply_resize(0, 0), None);
        assert_eq!(visibility.apply_resize(800, 600), Some(true));
        assert_eq!(visibility.apply_resize(900, 600), None);
    }
}

#[cfg(test)]
mod deep_link_gate_tests {
    use super::accepts_deep_link;

    #[test]
    fn the_shell_gate_accepts_both_callback_shapes() {
        for url in [
            "ai.cottage.app://auth/callback?grant=opaque",
            "ai.cottage.app://auth/callback?error=denied",
            "https://app.cottage.abhigya.ai/api/auth/native/callback?grant=opaque",
            "https://app.cottage.abhigya.ai/api/auth/native/callback?error=denied",
            "ai.cottage.app://chat/conv-1",
        ] {
            assert!(accepts_deep_link(url), "{url}");
        }
    }

    #[test]
    fn the_shell_gate_drops_every_other_link() {
        for url in [
            "https://app.cottage.abhigya.ai/",
            "https://app.cottage.abhigya.ai/api/auth/native/other?grant=g",
            "https://example.test/api/auth/native/callback?grant=g",
            concat!(
                "http://app.",
                "cottage.abhigya.",
                "ai/api/auth/native/callback?grant=g"
            ),
            "ai.cottage.app://other/callback?grant=g",
            "ai.cottage.app://auth/callback?grant=g&next=evil",
            "https://app.cottage.abhigya.ai/api/auth/native/callback?grant=a&grant=b",
            "https://app.cottage.abhigya.ai/api/auth/native/callback?grant=g#",
            "not a url",
            "ai.cottage.app://chat/",
            "ai.cottage.app://chat/conv?x=1",
            "ai.cottage.app://chat/conv#frag",
            "ai.cottage.app://chat/a/b",
            "ai.cottage.app://chat/conv%20id",
        ] {
            assert!(!accepts_deep_link(url), "{url}");
        }
    }
}

#[cfg(test)]
mod agent_registration_tests {
    /// The agent commands every shell exposes. The desktop handler is checked
    /// too, so a change that only touches the phone lists is caught as well.
    const AGENT_COMMANDS: [&str; 23] = [
        "agent_start",
        "agent_pick_workspace_root",
        "agent_set_device_tools",
        "agent_prompt",
        "agent_cancel",
        "agent_stop",
        "agent_status",
        "agent_consent",
        "agent_permission_reply",
        "agent_grants",
        "agent_grant_add",
        "agent_grant_remove",
        "agent_grants_clear",
        "agent_local_bash_get",
        "agent_local_bash_set",
        "agent_web_search_get",
        "agent_web_search_set",
        "agent_permission_mode_get",
        "agent_permission_mode_set",
        "agent_seed_pin",
        "agent_workspace_entries",
        "agent_workspace_preview",
        "agent_workspace_read",
    ];

    /// The SSH host commands only the desktop shell exposes. Phones lack the
    /// system `ssh` binary, the SSH config, and the bundled remote helper.
    const REMOTE_AGENT_COMMANDS: [&str; 14] = [
        "agent_remote_hosts",
        "agent_remote_add_host",
        "agent_remote_setup_host",
        "agent_remote_connect",
        "agent_remote_disconnect",
        "agent_remote_fs_list",
        "agent_remote_browse",
        "agent_remote_prompt",
        "agent_remote_cancel",
        "agent_remote_permission_reply",
        "agent_remote_rules",
        "agent_remote_rule_add",
        "agent_remote_rule_revoke",
        "agent_remote_stop",
    ];

    /// The `generate_handler!` lists, in source order: desktop, Android, iOS.
    ///
    /// The needle is assembled at run time so this test's own source does not
    /// match it: the file is read whole, and a literal here would add a fourth
    /// block.
    fn handler_lists() -> Vec<&'static str> {
        let needle = ["generate", "_handler!["].concat();
        include_str!("lib.rs")
            .split(needle.as_str())
            .skip(1)
            .map(|rest| rest.split("])").next().unwrap_or(rest))
            .collect()
    }

    #[test]
    fn renderer_cannot_approve_a_workspace_root_without_the_native_picker() {
        let handlers = handler_lists();
        for handler in &handlers {
            assert!(
                !handler.contains("agent_approve_workspace_root"),
                "an arbitrary approval command is exposed to the renderer"
            );
            assert!(
                handler.contains("agent::runtime::agent_pick_workspace_root"),
                "the host-side picker command is missing"
            );
        }
    }

    #[test]
    fn every_shell_registers_every_agent_command() {
        let handlers = handler_lists();
        assert_eq!(handlers.len(), 3, "desktop, Android and iOS handlers");
        for (index, handler) in handlers.iter().enumerate() {
            for command in AGENT_COMMANDS {
                assert!(
                    handler.contains(&format!("agent::runtime::{command}")),
                    "handler {index} omits {command}"
                );
            }
        }
    }

    #[test]
    fn only_the_desktop_shell_registers_remote_agent_commands() {
        let handlers = handler_lists();
        assert_eq!(handlers.len(), 3, "desktop, Android and iOS handlers");
        let desktop = handlers[0];
        for command in REMOTE_AGENT_COMMANDS {
            let needle = format!("agent::runtime::{command}");
            assert!(desktop.contains(&needle), "desktop handler omits {command}");
            for (index, handler) in handlers.iter().enumerate().skip(1) {
                assert!(
                    !handler.contains(&needle),
                    "phone handler {index} exposes {command}"
                );
            }
        }
    }

    const RELEASE_TRUST_COMMANDS: [&str; 3] = [
        "release_floor_admit",
        "agent_import_legacy_pins",
        "agent_legacy_import_complete",
    ];

    #[test]
    fn every_shell_registers_the_release_floor_commands() {
        let handlers = handler_lists();
        assert_eq!(handlers.len(), 3, "desktop, Android and iOS handlers");
        for (index, handler) in handlers.iter().enumerate() {
            for command in RELEASE_TRUST_COMMANDS {
                assert!(
                    handler.contains(&format!("agent::runtime::{command}")),
                    "handler {index} omits {command}"
                );
            }
        }
    }

    /// The connector commands every shell exposes.
    const CONNECTOR_COMMANDS: [&str; 8] = [
        "connectors_api_key",
        "connectors_begin",
        "connectors_catalog",
        "connectors_cancel",
        "connectors_complete",
        "connectors_disconnect",
        "connectors_list",
        "connectors_open",
    ];

    /// The bundled voice's interruptible commands: desktop uses them with its
    /// live capture, and Android needs the same commands registered because its
    /// own cloud voice plays through cpal with a real render reference. The OS
    /// recogniser session the loop opens during the reply detects the talk-over.
    const INTERRUPTIBLE_SPEECH_COMMANDS: [&str; 3] = [
        "dictation::speech_speak_interruptible",
        "dictation::speech_open_interruptible",
        "dictation::speech_close_interruptible",
    ];

    #[test]
    fn every_shell_with_the_bundled_voice_registers_its_interruptible_commands() {
        let handlers = handler_lists();
        assert_eq!(handlers.len(), 3, "desktop, Android and iOS handlers");
        for index in [0, 1] {
            for command in INTERRUPTIBLE_SPEECH_COMMANDS {
                assert!(
                    handlers[index].contains(command),
                    "handler {index} omits {command}"
                );
            }
        }
    }

    #[test]
    fn every_shell_registers_every_connector_command() {
        let handlers = handler_lists();
        assert_eq!(handlers.len(), 3, "desktop, Android and iOS handlers");
        for (index, handler) in handlers.iter().enumerate() {
            for command in CONNECTOR_COMMANDS {
                assert!(
                    handler.contains(&format!("connectors::commands::{command}")),
                    "handler {index} omits {command}"
                );
            }
        }
    }

    /// The control commands every shell exposes.
    const CONTROL_COMMANDS: [&str; 9] = [
        "control_configure",
        "control_update_token",
        "control_identity",
        "control_connect",
        "control_disconnect",
        "control_status",
        "control_request",
        "control_get_peer_key",
        "control_set_peer_keys",
    ];

    #[test]
    fn every_shell_registers_every_control_command() {
        let handlers = handler_lists();
        assert_eq!(handlers.len(), 3, "desktop, Android and iOS handlers");
        for (index, handler) in handlers.iter().enumerate() {
            for command in CONTROL_COMMANDS {
                assert!(
                    handler.contains(&format!("agent::control::commands::{command}")),
                    "handler {index} omits {command}"
                );
            }
        }
    }

    /// The push bridge commands every shell exposes. Desktop and mobile both
    /// compile the commands; mobile implementations report unavailable until
    /// native APNs/FCM hooks are added.
    const PUSH_COMMANDS: [&str; 5] = [
        "push_request_permission",
        "push_get_token",
        "push_set_foreground",
        "push_handle_notification",
        "push_take_launch_target",
    ];

    #[test]
    fn every_shell_registers_the_control_token_command() {
        let handlers = handler_lists();
        assert_eq!(handlers.len(), 3, "desktop, Android and iOS handlers");
        for (index, handler) in handlers.iter().enumerate() {
            assert!(
                handler.contains("m1_auth::m1_control_token"),
                "handler {index} omits m1_auth::m1_control_token"
            );
        }
    }

    #[test]
    fn every_shell_registers_the_workspace_fetch_command() {
        let handlers = handler_lists();
        assert_eq!(handlers.len(), 3, "desktop, Android and iOS handlers");
        for (index, handler) in handlers.iter().enumerate() {
            assert!(
                handler.contains("m1_auth::m1_workspace_fetch"),
                "handler {index} omits m1_auth::m1_workspace_fetch"
            );
        }
    }

    #[test]
    fn every_shell_registers_the_device_identity_command() {
        let handlers = handler_lists();
        assert_eq!(handlers.len(), 3, "desktop, Android and iOS handlers");
        for (index, handler) in handlers.iter().enumerate() {
            assert!(
                handler.contains("device_identity::device_identity"),
                "handler {index} omits device_identity::device_identity"
            );
        }
    }

    #[test]
    fn every_shell_registers_every_push_command() {
        let handlers = handler_lists();
        assert_eq!(handlers.len(), 3, "desktop, Android and iOS handlers");
        for (index, handler) in handlers.iter().enumerate() {
            for command in PUSH_COMMANDS {
                assert!(
                    handler.contains(&format!("push::{command}")),
                    "handler {index} omits {command}"
                );
            }
        }
    }
}
