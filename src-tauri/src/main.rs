#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod assistant;
mod deployment;
mod monitor;
mod offline_image;
mod packages;
mod setup_iso;
mod setup_media;
mod windows_jobs;

use serde::Deserialize;
use std::{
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
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS},
        System::Threading::CreateMutexW,
    },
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
pub(crate) struct CatalogEntry {
    id: String,
    section: String,
    #[serde(flatten)]
    settings: windows_jobs::Settings,
    winget: Option<String>,
    choco: Option<String>,
    #[serde(default, rename = "localOnly")]
    local_only: bool,
}

fn catalog() -> &'static [CatalogEntry] {
    CATALOG.get_or_init(|| {
        serde_json::from_str::<Catalog>(include_str!("../../catalog/windows.json"))
            .expect("embedded catalog must be valid")
            .items
    })
}

fn windows_command(exe: &str) -> Command {
    let mut command = Command::new(exe);
    command.creation_flags(NO_WINDOW).stdin(Stdio::null());
    command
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

struct Job(isize);
impl Job {
    fn start() -> Result<Self, String> {
        BUSY.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| "busy")?;
        let handle =
            unsafe { CreateMutexW(std::ptr::null(), 0, w!("Global\\Nuse.Windows.Job.v1")) };
        // The named handle's lifetime locks the job across desktop and CLI
        // processes. No thread takes ownership of the mutex itself.
        if handle.is_null() || unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
            if !handle.is_null() {
                unsafe {
                    CloseHandle(handle);
                }
            }
            BUSY.store(false, Ordering::Release);
            return Err("busy".into());
        }
        Ok(Self(handle as isize))
    }
}
impl Drop for Job {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0 as _);
        }
        BUSY.store(false, Ordering::Release);
    }
}

#[tauri::command]
async fn run_job(
    app: AppHandle,
    action: String,
    ids: Vec<String>,
) -> Result<windows_jobs::JobResult, String> {
    let entries = windows_jobs::validate(&ids, &action)?;
    let job = Job::start()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _job = job;
        windows_jobs::run(Some(&app), &action, &entries)
    })
    .await
    .map_err(|_| "job".to_owned())?
}

#[tauri::command]
async fn scan_catalog(section: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || windows_jobs::status(&section))
        .await
        .map_err(|_| "scanFailed".to_owned())?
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
    let directory = PathBuf::from(local).join("Nuse/logs");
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
    deployment::handle_command();
    offline_image::handle_worker();
    windows_jobs::handle_worker();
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
            scan_catalog,
            deployment::approve_deployment,
            deployment::list_deployments,
            deployment::revoke_deployment,
            setup_media::save_answer_file,
            setup_media::build_setup_media,
            offline_image::service_image,
            open_link,
            tray_language,
            tray_appearance,
            read_pc_hardware,
            monitor::monitor_inventory,
            monitor::monitor_sample,
            monitor::monitor_stop,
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
