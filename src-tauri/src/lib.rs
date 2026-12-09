mod audio;
#[cfg(desktop)]
mod files;
mod gpu;
mod history;
#[cfg(mobile)]
mod mobile;
mod net;
mod notes;
#[cfg(desktop)]
mod pipeline;
mod platform;
mod polish;
mod settings;
mod stt;
#[cfg(desktop)]
mod updates;

#[cfg(desktop)]
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use futures_util::StreamExt;
use serde::Serialize;
#[cfg(desktop)]
use tauri::menu::{CheckMenuItem, Menu, MenuItem, Submenu};
#[cfg(desktop)]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State};
#[cfg(desktop)]
use tauri::{PhysicalPosition, WebviewWindowBuilder, WindowEvent};
#[cfg(desktop)]
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
#[cfg(desktop)]
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use history::{History, HistoryEntry};
use notes::{Note, Notes};
#[cfg(desktop)]
use pipeline::{Dictation, Kind};
use settings::{RemoteSettings, Settings, Transform};

pub struct AppState {
    settings: Mutex<Settings>,
    settings_path: PathBuf,
    models_dir: PathBuf,
    local: Arc<stt::LocalWhisper>,
    text_model: Arc<polish::LocalTextModel>,
    #[cfg(desktop)]
    dictation: Mutex<Dictation>,
    history: Mutex<History>,
    /// Registered shortcut id → what it does.
    #[cfg(desktop)]
    hotkeys: Mutex<HashMap<u32, Action>>,
    /// Configured hotkeys another app already holds.
    #[cfg(desktop)]
    taken_hotkeys: Mutex<Vec<String>>,
    notes: Mutex<Notes>,
    /// While set, dictations are added to this note instead of pasted.
    capture: Mutex<Option<u64>>,
}

#[cfg(desktop)]
/// What a global hotkey does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Action {
    Dictate,
    Summary,
    Command,
    Transform,
    Undo,
    Repaste,
}

/// (name, approximate size in MB) from ggerganov/whisper.cpp on Hugging Face.
const MODELS: &[(&str, u32)] = &[
    ("tiny", 75),
    ("base", 142),
    ("small", 466),
    ("small-q5_1", 190),
    ("medium-q5_0", 514),
    ("large-v3-turbo-q5_0", 547),
];

/// (name, approximate size in MB, what to expect, GGUF URL) for cleanup,
/// formatting and summaries. The 1.5B was picked by testing on Dutch/English
/// dictations as the smallest model that keeps the speaker's language instead
/// of translating to English; the bigger ones follow instructions better.
const TEXT_MODELS: &[(&str, u32, &str, &str)] = &[
    (
        "qwen2.5-1.5b",
        1066,
        "Needs ~2 GB RAM. A few seconds per dictation on a laptop CPU. Fine for formatting; shaky on self-corrections.",
        "https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf",
    ),
    (
        "qwen2.5-3b",
        2105,
        "Needs ~3.5 GB RAM, about twice as slow. Noticeably better at Medium cleanup and transforms.",
        "https://huggingface.co/Qwen/Qwen2.5-3B-Instruct-GGUF/resolve/main/qwen2.5-3b-instruct-q4_k_m.gguf",
    ),
    (
        "qwen2.5-7b",
        4683,
        "Needs ~6.5 GB RAM; slow without a GPU, 10-30 s per dictation on a laptop. The best local quality.",
        "https://huggingface.co/bartowski/Qwen2.5-7B-Instruct-GGUF/resolve/main/Qwen2.5-7B-Instruct-Q4_K_M.gguf",
    ),
];

#[derive(Serialize)]
struct ModelInfo {
    name: &'static str,
    size_mb: u32,
    note: &'static str,
    downloaded: bool,
}

type CmdResult<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[tauri::command]
fn get_settings(state: State<AppState>) -> Settings {
    state.settings.lock().unwrap().clone()
}

#[cfg(desktop)]
#[tauri::command]
fn save_settings(app: AppHandle, state: State<AppState>, settings: Settings) -> CmdResult<Vec<String>> {
    let previous = state.settings.lock().unwrap().clone();
    let (hotkeys, taken) = register_hotkeys(&app, &settings)?;
    let was_set = |hotkey: &str| configured_hotkeys(&previous).iter().any(|(_, h)| *h == hotkey);
    if let Some(hotkey) = taken.iter().find(|h| !was_set(h.as_str())) {
        // A newly picked hotkey is taken: keep the old ones and don't save.
        let (hotkeys, _) = register_hotkeys(&app, &previous)?;
        *state.hotkeys.lock().unwrap() = hotkeys;
        return Err(format!("{hotkey} is already used by another app; pick a different key"));
    }
    *state.hotkeys.lock().unwrap() = hotkeys;
    *state.taken_hotkeys.lock().unwrap() = taken.clone();
    settings.save(&state.settings_path).map_err(err)?;
    *state.settings.lock().unwrap() = settings.clone();
    state.local.set_gpu(settings.gpu);
    state.text_model.set_gpu(settings.gpu);
    if previous.engine != settings.engine || previous.local_model != settings.local_model || previous.gpu != settings.gpu {
        warm_up(&app);
    }
    if previous.keep_history && !settings.keep_history {
        state.history.lock().unwrap().forget_file();
    }
    if previous.autostart != settings.autostart {
        apply_autostart(&app, settings.autostart)?;
    }
    Ok(taken)
}

#[cfg(desktop)]
fn apply_autostart(app: &AppHandle, on: bool) -> CmdResult<()> {
    let launcher = app.autolaunch();
    let result = if on { launcher.enable() } else { launcher.disable() };
    result.map_err(|e| format!("couldn't change start-with-Windows: {e}"))
}

/// Preloads the local model off-thread so the first dictation is fast.
fn warm_up(app: &AppHandle) {
    let state = app.state::<AppState>();
    let settings = state.settings.lock().unwrap().clone();
    if settings.engine != settings::Engine::Local {
        return;
    }
    let model = settings::model_path(&state.models_dir, &settings.local_model);
    let local = state.local.clone();
    tauri::async_runtime::spawn_blocking(move || local.warm_up(&model));
}

#[cfg(desktop)]
#[tauri::command]
fn list_microphones() -> Vec<String> {
    audio::input_devices()
}

#[tauri::command]
fn list_models(state: State<AppState>) -> Vec<ModelInfo> {
    MODELS
        .iter()
        .map(|&(name, size_mb)| ModelInfo {
            name,
            size_mb,
            note: "",
            downloaded: settings::model_path(&state.models_dir, name).exists(),
        })
        .collect()
}

#[tauri::command]
fn list_text_models(state: State<AppState>) -> Vec<ModelInfo> {
    TEXT_MODELS
        .iter()
        .map(|&(name, size_mb, note, _)| ModelInfo {
            name,
            size_mb,
            note,
            downloaded: settings::text_model_path(&state.models_dir, name).exists(),
        })
        .collect()
}

#[derive(Clone, Serialize)]
struct Progress {
    name: String,
    downloaded: u64,
    total: u64,
}

/// Downloads a whisper model, or a text model when `text` is set.
#[tauri::command]
async fn download_model(app: AppHandle, name: String, text: Option<bool>) -> CmdResult<()> {
    let dir = app.state::<AppState>().models_dir.clone();
    let (url, final_path) = if text.unwrap_or(false) {
        let (_, _, _, url) = TEXT_MODELS
            .iter()
            .find(|(n, ..)| *n == name)
            .ok_or_else(|| format!("unknown model {name}"))?;
        (url.to_string(), settings::text_model_path(&dir, &name))
    } else {
        if !MODELS.iter().any(|(n, _)| *n == name) {
            return Err(format!("unknown model {name}"));
        }
        let url = format!("https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-{name}.bin");
        (url, settings::model_path(&dir, &name))
    };
    std::fs::create_dir_all(&dir).map_err(err)?;
    let resp = net::client().get(&url).send().await.map_err(err)?.error_for_status().map_err(err)?;
    let total = resp.content_length().unwrap_or(0);
    let part = final_path.with_extension("part");
    let mut file = std::fs::File::create(&part).map_err(err)?;
    let mut downloaded = 0u64;
    let mut last_emit = 0u64;
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(err)?;
        std::io::Write::write_all(&mut file, &chunk).map_err(err)?;
        downloaded += chunk.len() as u64;
        if downloaded - last_emit > 2 * 1024 * 1024 || downloaded == total {
            last_emit = downloaded;
            let _ = app.emit("model-progress", Progress { name: name.clone(), downloaded, total });
        }
    }
    drop(file);
    std::fs::rename(&part, &final_path).map_err(err)?;
    Ok(())
}

#[tauri::command]
async fn test_remote(remote: RemoteSettings) -> CmdResult<String> {
    stt::test_remote(&remote).await.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn test_text_remote(remote: RemoteSettings) -> CmdResult<String> {
    polish::test_remote(&remote).await.map_err(|e| format!("{e:#}"))
}

/// OpenRouter's model ids, for the model fields' suggestions: speech to text
/// when `transcription`, chat models otherwise.
#[tauri::command]
async fn openrouter_models(transcription: bool) -> CmdResult<Vec<String>> {
    net::openrouter_models(transcription).await.map_err(|e| format!("{e:#}"))
}

#[tauri::command]
fn get_history(state: State<AppState>) -> Vec<HistoryEntry> {
    state.history.lock().unwrap().entries()
}

#[tauri::command]
fn clear_history(state: State<AppState>) {
    state.history.lock().unwrap().clear();
}

#[cfg(desktop)]
fn parse_hotkey(hotkey: &str) -> CmdResult<Shortcut> {
    hotkey.parse().map_err(|e| format!("invalid hotkey {hotkey:?}: {e}"))
}

#[cfg(desktop)]
fn configured_hotkeys(settings: &Settings) -> [(Action, &str); 6] {
    [
        (Action::Dictate, settings.hotkey.as_str()),
        (Action::Summary, settings.summary_hotkey.as_str()),
        (Action::Command, settings.command_hotkey.as_str()),
        (Action::Transform, settings.transform_hotkey.as_str()),
        (Action::Undo, settings.undo_hotkey.as_str()),
        (Action::Repaste, settings.repaste_hotkey.as_str()),
    ]
}

#[cfg(desktop)]
/// Registers every configured hotkey (an empty one is off) and returns the
/// shortcut id → action map the handler looks up, plus the hotkeys another app
/// already holds. Those stay off; they don't take the other hotkeys down.
fn register_hotkeys(app: &AppHandle, settings: &Settings) -> CmdResult<(HashMap<u32, Action>, Vec<String>)> {
    let mut ids = HashSet::new();
    let mut shortcuts = Vec::new();
    for (action, hotkey) in configured_hotkeys(settings) {
        if hotkey.trim().is_empty() {
            if action == Action::Dictate {
                return Err("the dictation hotkey can't be empty".into());
            }
            continue;
        }
        let shortcut = parse_hotkey(hotkey)?;
        if !ids.insert(shortcut.id()) {
            return Err(format!("{hotkey} is used for two things; pick a different key"));
        }
        shortcuts.push((shortcut, action, hotkey));
    }
    let gs = app.global_shortcut();
    gs.unregister_all().map_err(err)?;
    let mut map = HashMap::new();
    let mut taken = Vec::new();
    for (shortcut, action, hotkey) in shortcuts {
        let id = shortcut.id();
        match gs.register(shortcut) {
            Ok(()) => {
                map.insert(id, action);
            }
            Err(e) => {
                log::warn!("couldn't register {hotkey}: {e}");
                taken.push(hotkey.to_owned());
            }
        }
    }
    Ok((map, taken))
}

#[cfg(desktop)]
/// Configured hotkeys that another app holds, so they're off.
#[tauri::command]
fn taken_hotkeys(state: State<AppState>) -> Vec<String> {
    state.taken_hotkeys.lock().unwrap().clone()
}

#[cfg(desktop)]
fn on_shortcut(app: &AppHandle, shortcut: &Shortcut, pressed: bool) {
    let Some(state) = app.try_state::<AppState>() else { return };
    let action = state.hotkeys.lock().unwrap().get(&shortcut.id()).copied();
    match action {
        Some(Action::Dictate) => pipeline::on_hotkey(app, pressed, Kind::Dictate),
        Some(Action::Summary) => pipeline::on_hotkey(app, pressed, Kind::Summary),
        Some(Action::Command) => pipeline::on_hotkey(app, pressed, Kind::Command),
        Some(Action::Transform) if pressed => pipeline::transform(app),
        Some(Action::Undo) if pressed => pipeline::paste_last(app, true),
        Some(Action::Repaste) if pressed => pipeline::paste_last(app, false),
        _ => {}
    }
}

#[tauri::command]
fn list_notes(state: State<AppState>) -> Vec<Note> {
    state.notes.lock().unwrap().all()
}

#[tauri::command]
fn save_note(state: State<AppState>, note: Note) -> Note {
    state.notes.lock().unwrap().save(note)
}

#[tauri::command]
fn delete_note(state: State<AppState>, id: u64) {
    state.notes.lock().unwrap().delete(id);
    let mut capture = state.capture.lock().unwrap();
    if *capture == Some(id) {
        *capture = None;
    }
}

#[tauri::command]
fn append_to_note(state: State<AppState>, id: u64, text: String) -> Note {
    state.notes.lock().unwrap().append(id, &text)
}

/// Routes dictations into `id` instead of the focused app; `None` stops that.
#[tauri::command]
fn set_capture(state: State<AppState>, id: Option<u64>) {
    *state.capture.lock().unwrap() = id;
}

#[tauri::command]
fn get_capture(state: State<AppState>) -> Option<u64> {
    *state.capture.lock().unwrap()
}

/// Runs a transform on text from the UI (a note), with the configured model.
#[tauri::command]
async fn rewrite(app: AppHandle, text: String, transform: Transform) -> CmdResult<String> {
    let state = app.state::<AppState>();
    let settings = state.settings.lock().unwrap().clone();
    let task = polish::Task::transform(transform, &settings);
    let language = polish::detect_language(&text).or_else(|| settings.language_code());
    polish::apply(&settings, &state.text_model, &state.models_dir, &task, &text, language)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[cfg(desktop)]
/// (whisper code, menu label) in the tray's Language submenu.
const TRAY_LANGUAGES: &[(&str, &str)] = &[
    ("auto", "Detect automatically"),
    ("nl", "Dutch"),
    ("en", "English"),
    ("de", "German"),
    ("fr", "French"),
];

#[cfg(desktop)]
struct TrayLanguages(Mutex<Vec<CheckMenuItem<tauri::Wry>>>);

#[cfg(desktop)]
fn set_language_from_tray(app: &AppHandle, code: &str) {
    let state = app.state::<AppState>();
    let settings = {
        let mut settings = state.settings.lock().unwrap();
        settings.language = code.to_owned();
        settings.clone()
    };
    if let Err(e) = settings.save(&state.settings_path) {
        log::warn!("couldn't save language: {e}");
    }
    for item in app.state::<TrayLanguages>().0.lock().unwrap().iter() {
        let _ = item.set_checked(item.id().as_ref() == format!("lang:{code}"));
    }
    let _ = app.emit("settings-changed", settings);
}

#[cfg(desktop)]
fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

#[cfg(desktop)]
/// Windows' folder picker; `None` when cancelled.
#[tauri::command]
async fn pick_folder(app: AppHandle, title: String) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = app.dialog().file().set_title(title);
        if let Some(main) = app.get_webview_window("main") {
            dialog = dialog.set_parent(&main);
        }
        dialog.blocking_pick_folder()
    })
    .await
    .ok()
    .flatten()
    .and_then(|p| p.into_path().ok())
    .map(|p| p.display().to_string())
}

#[cfg(desktop)]
/// Starts transcribing the folders in `settings.files` (saved first by the page).
#[tauri::command]
fn start_files(app: AppHandle, state: State<AppState>, batch: State<Arc<files::Batch>>) -> CmdResult<()> {
    let settings = state.settings.lock().unwrap().clone();
    files::start(app.clone(), batch.inner().clone(), settings, state.models_dir.clone()).map_err(|e| format!("{e:#}"))
}

#[cfg(desktop)]
#[tauri::command]
fn stop_files(app: AppHandle, batch: State<Arc<files::Batch>>) {
    batch.request_stop(&app);
}

#[cfg(desktop)]
#[tauri::command]
fn files_status(batch: State<Arc<files::Batch>>) -> files::Status {
    batch.status()
}

#[cfg(desktop)]
#[tauri::command]
fn open_folder(path: String) -> CmdResult<()> {
    let path = PathBuf::from(path);
    if !path.is_dir() {
        return Err(format!("{} doesn't exist yet", path.display()));
    }
    std::process::Command::new("explorer").arg(&path).spawn().map(|_| ()).map_err(err)
}

/// The graphics card the models run on when `gpu` is on; `None` means the CPU.
#[tauri::command]
async fn gpu_name() -> Option<String> {
    tauri::async_runtime::spawn_blocking(|| gpu::pick().map(|gpu| gpu.description.clone()))
        .await
        .ok()
        .flatten()
}

#[tauri::command]
fn app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

#[cfg(desktop)]
#[tauri::command]
fn get_update_status(updates: State<updates::Updates>) -> updates::Status {
    updates.status()
}

#[cfg(desktop)]
#[tauri::command]
async fn check_for_updates(app: AppHandle) {
    updates::check_and_download(&app).await;
}

#[cfg(desktop)]
#[tauri::command]
fn install_update(app: AppHandle) -> CmdResult<()> {
    updates::install(&app)
}

#[cfg(desktop)]
fn on_update_menu(app: &AppHandle) {
    if matches!(app.state::<updates::Updates>().status(), updates::Status::Ready { .. }) {
        if let Err(e) = updates::install(app) {
            log::warn!("{e}");
        }
    } else {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { updates::check_and_download(&app).await });
    }
}

#[cfg(desktop)]
fn place_pill(app: &AppHandle) -> tauri::Result<()> {
    let Some(pill) = app.get_webview_window("pill") else { return Ok(()) };
    if let Ok(hwnd) = pill.hwnd() {
        platform::make_overlay(hwnd.0 as _);
    }
    if let Some(monitor) = pill.primary_monitor()? {
        let area = monitor.work_area();
        let size = pill.outer_size()?;
        let margin = (24.0 * monitor.scale_factor()) as i32;
        pill.set_position(PhysicalPosition::new(
            area.position.x + (area.size.width as i32 - size.width as i32) / 2,
            area.position.y + area.size.height as i32 - size.height as i32 - margin,
        ))?;
    }
    Ok(())
}

#[cfg(mobile)]
#[tauri::mobile_entry_point]
pub fn run() {
    mobile::run()
}

/// The commands the Android page can call. Here rather than in mobile.rs:
/// a command is only reachable by the path it was declared at.
#[cfg(mobile)]
fn mobile_commands() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        mobile::save_settings,
        mobile::transcribe,
        get_settings,
        list_models,
        list_text_models,
        download_model,
        test_remote,
        openrouter_models,
        test_text_remote,
        get_history,
        clear_history,
        list_notes,
        save_note,
        delete_note,
        append_to_note,
        set_capture,
        get_capture,
        rewrite,
        app_version,
    ]
}

#[cfg(desktop)]
pub fn run() {
    tauri::Builder::default()
        // Stdout plus %LOCALAPPDATA%\com.talyxel.voice\logs.
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .build(),
        )
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec!["--hidden"])))
        .plugin(tauri_plugin_dialog::init())
        .manage(updates::Updates::default())
        .manage(Arc::new(files::Batch::default()))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    on_shortcut(app, shortcut, event.state() == ShortcutState::Pressed);
                })
                .build(),
        )
        .setup(|app| {
            // Before anything touches whisper (ggml starts Vulkan on first use).
            gpu::load_vulkan(&app.path().resource_dir()?);
            let config_dir = app.path().app_config_dir()?;
            let data_dir = app.path().app_data_dir()?;
            let settings_path = config_dir.join("settings.json");
            let settings = Settings::load(&settings_path);

            let (hotkeys, taken) = register_hotkeys(app.handle(), &settings).unwrap_or_else(|e| {
                log::error!("{e}");
                Default::default()
            });
            let history_days = if settings.keep_history { settings.history_days } else { 0 };
            let history = History::load(config_dir.join("history.json"), history_days);
            if !settings.keep_history {
                history.forget_file();
            }
            let llama_server = app.path().resource_dir()?.join("llama").join("llama-server.exe");
            let local = Arc::new(stt::LocalWhisper::default());
            local.set_gpu(settings.gpu);
            let text_model = polish::LocalTextModel::new(llama_server);
            text_model.set_gpu(settings.gpu);
            app.manage(AppState {
                settings: Mutex::new(settings),
                settings_path,
                models_dir: data_dir.join("models"),
                local,
                text_model,
                dictation: Mutex::new(Dictation::Idle),
                history: Mutex::new(history),
                hotkeys: Mutex::new(hotkeys),
                taken_hotkeys: Mutex::new(taken),
                notes: Mutex::new(Notes::load(config_dir.join("notes.json"))),
                capture: Mutex::new(None),
            });
            // Created here rather than from the config, so its first invoke
            // can't run before AppState is managed (the bundled page loads fast).
            // Started with Windows (`--hidden`), it stays in the tray.
            let hidden = std::env::args().any(|a| a == "--hidden");
            if let Some(main) = app.config().app.windows.iter().find(|w| w.label == "main") {
                let mut main = main.clone();
                main.visible = !hidden;
                WebviewWindowBuilder::from_config(app, &main)?.build()?;
            }
            // Re-register on every start so the entry survives reinstalls.
            if app.state::<AppState>().settings.lock().unwrap().autostart {
                if let Err(e) = apply_autostart(app.handle(), true) {
                    log::warn!("{e}");
                }
            }

            warm_up(app.handle());
            place_pill(app.handle())?;

            let open = MenuItem::with_id(app, "open", "Open TalyxelVoice", true, None::<&str>)?;
            let update = MenuItem::with_id(app, "update", "Check for updates", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            // Quick language switch, like Wispr's Flow Bar: handy when the
            // next dictation is in another language than usual.
            let current = app.state::<AppState>().settings.lock().unwrap().language.clone();
            let mut language_items = Vec::new();
            for (code, name) in TRAY_LANGUAGES {
                language_items.push(CheckMenuItem::with_id(
                    app,
                    format!("lang:{code}"),
                    *name,
                    true,
                    *code == current,
                    None::<&str>,
                )?);
            }
            let language_refs: Vec<&dyn tauri::menu::IsMenuItem<_>> =
                language_items.iter().map(|i| i as &dyn tauri::menu::IsMenuItem<_>).collect();
            let language = Submenu::with_items(app, "Language", true, &language_refs)?;
            app.manage(TrayLanguages(Mutex::new(language_items)));
            let menu = Menu::with_items(app, &[&open, &language, &update, &quit])?;
            *app.state::<updates::Updates>().tray_item.lock().unwrap() = Some(update);
            updates::start(app.handle().clone());
            TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("TalyxelVoice")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show_main(app),
                    "update" => on_update_menu(app),
                    "quit" => app.exit(0),
                    id => {
                        if let Some(code) = id.strip_prefix("lang:") {
                            set_language_from_tray(app, code);
                        }
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main(tray.app_handle());
                    }
                })
                .build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the settings window keeps the app alive in the tray.
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_settings,
            save_settings,
            taken_hotkeys,
            gpu_name,
            list_microphones,
            list_models,
            list_text_models,
            download_model,
            test_text_remote,
            test_remote,
            openrouter_models,
            get_history,
            clear_history,
            list_notes,
            save_note,
            delete_note,
            append_to_note,
            set_capture,
            get_capture,
            rewrite,
            app_version,
            get_update_status,
            check_for_updates,
            install_update,
            pick_folder,
            start_files,
            stop_files,
            files_status,
            open_folder,
        ])
        .run(tauri::generate_context!())
        .expect("error while running TalyxelVoice");
}
