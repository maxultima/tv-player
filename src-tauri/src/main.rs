#![cfg_attr(all(not(debug_assertions), target_os = "windows"), windows_subsystem = "windows")]

use tauri::Manager;

/// Jedna instance: prvni si drzi TCP port na loopbacku a na pozadi posloucha.
/// Druhe spusteni se pripoji (tim probudi okno bezici aplikace) a potichu skonci.
/// Zadna zavislost navic, jen std.
fn single_instance_setup(app: &tauri::App) {
    const PORT: u16 = 47831;
    match std::net::TcpListener::bind(("127.0.0.1", PORT)) {
        Ok(listener) => {
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                for stream in listener.incoming() {
                    if stream.is_ok() {
                        if let Some(w) = handle.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.unminimize();
                            let _ = w.set_focus();
                        }
                    }
                }
            });
        }
        Err(_) => {
            use std::io::Write;
            if let Ok(mut s) = std::net::TcpStream::connect_timeout(
                &"127.0.0.1:47831".parse().unwrap(),
                std::time::Duration::from_millis(300),
            ) {
                let _ = s.write_all(b"show");
                std::process::exit(0);
            }
            // Loopback je rozbity, ale jina instance neprokazana — pokracovat.
        }
    }
}

mod oneplay;
mod recorder;
mod state;
mod sweettv;
mod vault;
mod vodafone;
mod winstate;

/// Jednoduchy HTTP klient bez CORS omezeni (frontend bezi na tauri://).
/// Slouzi pro API SledovaniTV/Oneplay po vlozeni uzivatelskeho tokenu.
#[tauri::command]
fn app_build() -> serde_json::Value {
    serde_json::json!({ "version": env!("CARGO_PKG_VERSION"), "time": env!("BUILD_TIME") })
}

/// Akcni strukturovany denni log s automatickou retenci 3 dny (`logs/app-YYYY-MM-DD.log`).
fn utc_ymd_hms() -> (String, String) {
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days = secs.div_euclid(86400);
    let tod = secs.rem_euclid(86400);
    let h = tod / 3600;
    let m = (tod % 3600) / 60;
    let s = tod % 60;
    // Civil date from days since 1970-01-01 (Howard Hinnant algorithm).
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let yr = if mo <= 2 { y + 1 } else { y };
    (
        format!("{yr:04}-{mo:02}-{d:02}"),
        format!("{h:02}:{m:02}:{s:02}"),
    )
}

#[tauri::command]
fn app_log(app: tauri::AppHandle, level: Option<String>, tag: Option<String>, msg: String) -> Result<(), String> {
    use std::io::Write;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("logs");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let (ymd, hms) = utc_ymd_hms();
    let path = dir.join(format!("app-{ymd}.log"));
    let is_new = !path.exists();
    let lvl = level.unwrap_or_else(|| "INFO".to_string());
    let tg = tag.unwrap_or_else(|| "APP".to_string());
    let clean = msg.replace(['\r', '\n'], " ");
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    let _ = writeln!(f, "{hms} [{tg}] {lvl} {clean}");
    // Pri vytvoreni noveho denniho souboru promazat logy starsi nez 3 dny.
    if is_new {
        if let Ok(entries) = std::fs::read_dir(&dir) {
            let cutoff = std::time::SystemTime::now()
                .checked_sub(std::time::Duration::from_secs(3 * 86400));
            for entry in entries.flatten() {
                let p = entry.path();
                if p.extension().and_then(|e| e.to_str()) == Some("log") {
                    if let (Some(c), Ok(meta)) = (cutoff, entry.metadata()) {
                        if let Ok(modified) = meta.modified() {
                            if modified < c {
                                let _ = std::fs::remove_file(p);
                            }
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
async fn http_get(url: String, user_agent: Option<String>) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;
    let mut req = client.get(&url);
    if let Some(ua) = user_agent {
        req = req.header(reqwest::header::USER_AGENT, ua);
    }
    let res = req.send().await.map_err(|e| e.to_string())?;
    let status = res.status();
    let text = res.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("HTTP {}: {}", status, &text[..text.len().min(300)]));
    }
    Ok(text)
}

#[tauri::command]
async fn http_get_data_url(url: String) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| e.to_string())?;
    let res = client.get(&url).send().await.map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("HTTP {}", res.status()));
    }
    let ct = res
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("image/png")
        .split(';')
        .next()
        .unwrap_or("image/png")
        .to_string();
    let bytes = res.bytes().await.map_err(|e| e.to_string())?;
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut b64 = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for c in bytes.chunks(3) {
        let n = ((c[0] as u32) << 16)
            | ((*c.get(1).unwrap_or(&0) as u32) << 8)
            | (*c.get(2).unwrap_or(&0) as u32);
        b64.push(T[((n >> 18) & 63) as usize] as char);
        b64.push(T[((n >> 12) & 63) as usize] as char);
        b64.push(if c.len() > 1 { T[((n >> 6) & 63) as usize] as char } else { '=' });
        b64.push(if c.len() > 2 { T[(n & 63) as usize] as char } else { '=' });
    }
    Ok(format!("data:{};base64,{}", ct, b64))
}

#[tauri::command]
async fn net_check() -> bool {
    let Ok(client) = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(3))
        .build()
    else {
        return false;
    };
    for url in [
        "https://www.msftconnecttest.com/connecttest.txt",
        "https://clients3.google.com/generate_204",
    ] {
        if client.head(url).send().await.is_ok() {
            return true;
        }
    }
    false
}

#[tauri::command]
fn autostart_get() -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let out = std::process::Command::new("reg")
            .args(["query", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run", "/v", "TVClient"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| e.to_string())?;
        Ok(out.status.success())
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(false)
    }
}

#[tauri::command]
fn autostart_set(enabled: bool) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
        if enabled {
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            let val = format!("\"{}\"", exe.display());
            let out = std::process::Command::new("reg")
                .args(["add", key, "/v", "TVClient", "/t", "REG_SZ", "/d", &val, "/f"])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .map_err(|e| e.to_string())?;
            if !out.status.success() {
                return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
            }
            Ok(true)
        } else {
            let _ = std::process::Command::new("reg")
                .args(["delete", key, "/v", "TVClient", "/f"])
                .creation_flags(CREATE_NO_WINDOW)
                .output();
            Ok(false)
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = enabled;
        Ok(false)
    }
}

/// Otevre HTTPS odkaz ve vychozim prohlizeci systemu (napr. parovani SWEET.TV).
#[tauri::command]
fn open_external_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    if !url.starts_with("https://") {
        return Err("povoleny jsou pouze https:// odkazy".to_string());
    }
    use tauri_plugin_opener::OpenerExt;
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            http_get,
            http_get_data_url,
            oneplay::oneplay_call,
            sweettv::sweettv_post,
            vodafone::vodafone_post,
            open_external_url,
            vodafone::vodafone_get_b64,
            vault::vault_set,
            vault::vault_get,
            vault::vault_clear,
            vault::vault_debug,
            app_build,
            app_log,
            winstate::win_save,
            winstate::win_apply,
            winstate::win_start_drag,
            winstate::win_info,
            winstate::win_toggle_fullscreen,
            winstate::win_minimize,
            winstate::win_maximize_toggle,
            winstate::win_close,
            autostart_get,
            autostart_set,
            net_check,
            recorder::rec_start,
            recorder::rec_stop,
            recorder::rec_status,
            recorder::default_rec_dir,
            recorder::pick_folder,
            recorder::rec_encoders,
            recorder::rec_transcode
        ])
        .setup(|app| {
            single_instance_setup(app);
            // Dekorace vzdy vypnute (okno bez nadpisu); zadny plugin je nesmi prepsat.
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_decorations(false);
            }
            // Obnova geometrie rovnou v setupu (deterministicke, bez zavislosti na frontendu),
            // a pak kontrola viditelnosti na skutecne pozici.
            let _ = winstate::win_apply(app.handle().clone());
            // Ukladani geometrie pri presunu/zmeně velikosti (misto casovace): throttled na ~1 s.
            if let Some(w) = app.get_webview_window("main") {
                let h = app.handle().clone();
                let last = std::sync::Arc::new(std::sync::Mutex::new(std::time::Instant::now()));
                w.on_window_event(move |ev| {
                    use tauri::WindowEvent;
                    if !matches!(ev, WindowEvent::Moved(_) | WindowEvent::Resized(_)) {
                        return;
                    }
                    let save = match last.lock() {
                        Ok(mut t) => {
                            if t.elapsed() < std::time::Duration::from_secs(1) {
                                false
                            } else {
                                *t = std::time::Instant::now();
                                true
                            }
                        }
                        Err(_) => true,
                    };
                    if save {
                        let _ = winstate::win_save(h.clone());
                    }
                });
            }
            state::ensure_window_visible(app);
            // Pojistka: okno se vzdy ukaze, i kdyby neco selhalo.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(6)).await;
                if let Some(w) = handle.get_webview_window("main") {
                    let _ = w.show();
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("chyba pri behu TV klienta");
}
