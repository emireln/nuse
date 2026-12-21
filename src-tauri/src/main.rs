#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod assistant;

use serde::Deserialize;
use std::{
    io::Write,
    os::windows::process::CommandExt,
    path::PathBuf,
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        OnceLock,
    },
};
use tauri::{
    menu::{Menu, MenuItem},
    path::BaseDirectory,
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};

const NO_WINDOW: u32 = 0x08000000;
static BUSY: AtomicBool = AtomicBool::new(false);
static CATALOG: OnceLock<Vec<CatalogEntry>> = OnceLock::new();

#[tauri::command]
fn app_version() -> &'static str {
    env!("NUSE_APP_VERSION")
}

#[derive(Deserialize)]
struct Catalog {
    items: Vec<CatalogEntry>,
}

#[derive(Deserialize)]
struct CatalogEntry {
    id: String,
    section: String,
    kind: String,
    winget: Option<String>,
}

fn catalog() -> &'static [CatalogEntry] {
    CATALOG.get_or_init(|| {
        serde_json::from_str::<Catalog>(include_str!("../../generated/catalog.json"))
            .expect("generated catalog must be valid")
            .items
    })
}

fn validate(ids: &[String], action: &str) -> Result<Vec<&'static CatalogEntry>, String> {
    if ids.len() > catalog().len() || (ids.is_empty() && action != "upgrade") {
        return Err("selection".into());
    }
    ids.iter()
        .map(|id| {
            let item = catalog()
                .iter()
                .find(|item| &item.id == id)
                .ok_or_else(|| "selection".to_string())?;
            match action {
                "apply" if matches!(item.kind.as_str(), "Selection" | "Toggle") => Ok(item),
                "uninstall" if item.section == "apps" && item.winget.is_some() => Ok(item),
                _ => Err("selection".into()),
            }
        })
        .collect()
}

fn windows_command(exe: &str) -> Command {
    let mut command = Command::new(exe);
    command.creation_flags(NO_WINDOW).stdin(Stdio::null());
    command
}

fn engine_path(app: &AppHandle) -> Result<PathBuf, String> {
    let path = app
        .path()
        .resolve("engine.ps1", BaseDirectory::Resource)
        .map_err(|_| "engine".to_owned())?;
    if path.is_file() {
        return Ok(path);
    }
    if cfg!(debug_assertions) {
        let local = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../generated/winutil.ps1");
        if local.is_file() {
            return Ok(local);
        }
    }
    Err("engine".into())
}

fn powershell() -> Result<Command, String> {
    let system_root = std::env::var_os("SystemRoot").ok_or("engine")?;
    let exe = PathBuf::from(system_root).join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let mut command = Command::new(exe);
    command
        .creation_flags(NO_WINDOW)
        .stdin(Stdio::null())
        .args(["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass"]);
    Ok(command)
}

struct Job;
impl Job {
    fn start() -> Result<Self, String> {
        BUSY.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| Self)
            .map_err(|_| "busy".into())
    }
}
impl Drop for Job {
    fn drop(&mut self) {
        BUSY.store(false, Ordering::Release);
    }
}

#[tauri::command]
async fn run_job(app: AppHandle, action: String, ids: Vec<String>) -> Result<(), String> {
    let entries = validate(&ids, &action)?;
    let job = Job::start()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _job = job;
        match action.as_str() {
            "apply" => {
                let engine = engine_path(&app)?;
                let mut config = tempfile::Builder::new()
                    .suffix(".json")
                    .tempfile()
                    .map_err(|_| "file")?;
                let json = serde_json::to_vec(&ids).map_err(|_| "file")?;
                config.write_all(&json).map_err(|_| "file")?;
                let status = powershell()?
                    .arg("-File")
                    .arg(engine)
                    .arg("-Config")
                    .arg(config.path())
                    .status()
                    .map_err(|_| "engine")?;
                if !status.success() {
                    return Err("job".into());
                }
            }
            "uninstall" => {
                let mut failed = false;
                for item in entries {
                    if let Some(package) = &item.winget {
                        let status = windows_command("winget.exe")
                            .args([
                                "uninstall",
                                "--id",
                                package,
                                "--exact",
                                "--disable-interactivity",
                            ])
                            .status()
                            .map_err(|_| "winget")?;
                        failed |= !status.success();
                    }
                }
                if failed {
                    return Err("job".into());
                }
            }
            "upgrade" => {
                let status = windows_command("winget.exe")
                    .args([
                        "upgrade",
                        "--all",
                        "--accept-package-agreements",
                        "--accept-source-agreements",
                        "--disable-interactivity",
                    ])
                    .status()
                    .map_err(|_| "winget")?;
                if !status.success() {
                    return Err("job".into());
                }
            }
            _ => return Err("selection".into()),
        }
        Ok(())
    })
    .await
    .map_err(|_| "job".to_owned())?
}

#[tauri::command]
async fn open_compatibility(app: AppHandle, tab: u8) -> Result<(), String> {
    if !(1..=6).contains(&tab) {
        return Err("selection".into());
    }
    if BUSY.load(Ordering::Acquire) {
        return Err("busy".into());
    }
    let path = engine_path(&app)?;
    // The upstream GUI manages its own UAC prompt and process lifecycle.
    powershell()?
        .arg("-File")
        .arg(path)
        .arg("-NuseTab")
        .arg(tab.to_string())
        .spawn()
        .map_err(|_| "engine")?;
    Ok(())
}

#[tauri::command]
fn open_link(kind: &str) -> Result<(), String> {
    let target = match kind {
        "support" => "https://buymeacoffee.com/emireln",
        "releases" => "https://github.com/emireln/nuse/releases",
        "logs" => return open_logs(),
        _ => return Err("link".into()),
    };
    Command::new("explorer.exe")
        .arg(target)
        .spawn()
        .map_err(|_| "link".to_owned())?;
    Ok(())
}

fn open_logs() -> Result<(), String> {
    let local = std::env::var_os("LOCALAPPDATA").ok_or("link")?;
    let directory = PathBuf::from(local).join("winutil/logs");
    if !directory.is_dir() {
        return Err("logs".into());
    }
    Command::new("explorer.exe")
        .arg(directory)
        .spawn()
        .map_err(|_| "link".to_owned())?;
    Ok(())
}

fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[tauri::command]
fn tray_appearance(app: AppHandle, dark: bool) -> Result<(), String> {
    let pixels = if dark {
        include_bytes!("../icons/tray-dark.png").as_slice()
    } else {
        include_bytes!("../icons/tray-light.png").as_slice()
    };
    let icon = tauri::image::Image::from_bytes(pixels).map_err(|_| "tray")?;
    app.tray_by_id("nuse")
        .ok_or("tray")?
        .set_icon(Some(icon))
        .map_err(|_| "tray".into())
}

#[tauri::command]
async fn read_pc_hardware() -> Result<serde_json::Value, String> {
    // These display values are returned to the form. No identifiers or network data are read.
    const QUERY: &str = r#"
        [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
        $ErrorActionPreference = 'Stop'
        $pc = Get-CimInstance Win32_ComputerSystem -Property TotalPhysicalMemory
        $board = Get-CimInstance Win32_BaseBoard -Property Manufacturer,Product | Select-Object -First 1
        $os = Get-CimInstance Win32_OperatingSystem -Property Caption
        @{
            cpu = ((Get-CimInstance Win32_Processor -Property Name).Name | Select-Object -Unique) -join ' / '
            gpu = ((Get-CimInstance Win32_VideoController -Property Name).Name | Select-Object -Unique) -join ' / '
            memory = ([math]::Round($pc.TotalPhysicalMemory / 1GB)).ToString() + ' GB'
            motherboard = ("$($board.Manufacturer) $($board.Product)").Trim()
            storage = ((Get-CimInstance Win32_DiskDrive -Property Size |
                Where-Object Size | ForEach-Object { ([math]::Round($_.Size / 1GB)).ToString() + ' GB' }) -join ' / ')
            os = $os.Caption
        } | ConvertTo-Json -Compress
    "#;
    tauri::async_runtime::spawn_blocking(|| {
        let result = powershell()?
            .args(["-NonInteractive", "-Command", QUERY])
            .output()
            .map_err(|_| "detectFailed")?;
        if !result.status.success() {
            return Err("detectFailed".into());
        }
        serde_json::from_slice(&result.stdout).map_err(|_| "detectFailed".into())
    })
    .await
    .map_err(|_| "detectFailed".to_owned())?
}

#[tauri::command]
fn tray_language(app: AppHandle, pt: bool) -> Result<(), String> {
    let open = MenuItem::with_id(
        &app,
        "open",
        if pt { "Abrir Nuse" } else { "Open Nuse" },
        true,
        None::<&str>,
    )
    .map_err(|_| "tray")?;
    let quit = MenuItem::with_id(
        &app,
        "quit",
        if pt { "Sair" } else { "Quit" },
        true,
        None::<&str>,
    )
    .map_err(|_| "tray")?;
    let menu = Menu::with_items(&app, &[&open, &quit]).map_err(|_| "tray")?;
    app.tray_by_id("nuse")
        .ok_or("tray")?
        .set_menu(Some(menu))
        .map_err(|_| "tray".into())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)))
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let icon = app.default_window_icon().cloned().expect("Nuse icon");
            TrayIconBuilder::with_id("nuse")
                .icon(icon)
                .tooltip("Nuse")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show(app),
                    "quit" if !BUSY.load(Ordering::Acquire) => app.exit(0),
                    "quit" => show(app),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if matches!(
                        event,
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        }
                    ) {
                        show(tray.app_handle());
                    }
                })
                .build(app)?;
            tray_language(app.handle().clone(), false).map_err(std::io::Error::other)?;
            tray_appearance(app.handle().clone(), true).map_err(std::io::Error::other)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            app_version,
            run_job,
            open_compatibility,
            open_link,
            tray_language,
            tray_appearance,
            read_pc_hardware,
            assistant::assistant_key_status,
            assistant::assistant_store_key,
            assistant::assistant_remove_key,
            assistant::assistant_models,
            assistant::assistant_snapshot,
            assistant::assistant_chat,
            assistant::assistant_run_action
        ])
        .run(tauri::generate_context!())
        .expect("could not start Nuse");
}
