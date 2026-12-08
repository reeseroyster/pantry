#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod server;

use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager};

static SERVER_STARTED: AtomicBool = AtomicBool::new(false);
const DEFAULT_PORT: u16 = 8087;

#[derive(Serialize)]
struct HostStartResult {
    local_url: String,
    lan_url: String,
    port: u16,
}

#[tauri::command]
fn start_host_server(app: AppHandle) -> Result<HostStartResult, String> {
    let data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?;
    let db_path = data_dir.join("pantry.db");
    let static_dir = app
        .path()
        .resource_dir()
        .unwrap_or_else(|_| data_dir.clone())
        .join("dist");

    if !SERVER_STARTED.swap(true, Ordering::SeqCst) {
        let db_clone = db_path.clone();
        let static_clone = static_dir.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(e) = server::run_server(db_clone, static_clone, DEFAULT_PORT).await {
                eprintln!("Pantry host server error: {}", e);
                SERVER_STARTED.store(false, Ordering::SeqCst);
            }
        });
    }

    let lan_ip = server::detect_lan_ip();
    Ok(HostStartResult {
        local_url: format!("http://127.0.0.1:{}", DEFAULT_PORT),
        lan_url: format!("http://{}:{}", lan_ip, DEFAULT_PORT),
        port: DEFAULT_PORT,
    })
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![start_host_server])
        .run(tauri::generate_context!())
        .expect("error while running Pantry desktop");
}
