use serde_json::{json, Value};

const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const ORIGIN: &str = "https://sweet.tv";
const REFERER: &str = "https://sweet.tv/";
const X_DEVICE: &str = "1;22;0;2;3.7.1";
const API_BASE: &str = "https://api.sweet.tv/";

/// Povoli jen relativni cestu k endpointu na api.sweet.tv (zadne .. ani schema).
fn build_sweettv_url(path: &str) -> Result<String, String> {
    let trimmed = path.trim().trim_start_matches('/');
    if trimmed.is_empty()
        || trimmed.contains("://")
        || trimmed.contains("..")
        || trimmed.contains('@')
        || trimmed.contains('\\')
        || trimmed.chars().any(|c| c.is_whitespace())
    {
        return Err("sweettv_post: neplatna cesta".to_string());
    }
    Ok(format!("{API_BASE}{trimmed}"))
}

/// CORS-free POST pro SWEET.TV API (`https://api.sweet.tv/<path>`).
#[tauri::command]
pub async fn sweettv_post(
    path: String,
    body: String,
    token: Option<String>,
    lang: Option<String>,
) -> Result<Value, String> {
    let url = build_sweettv_url(&path)?;
    let accept_lang = lang
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("cs");

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(25))
        .build()
        .map_err(|e| e.to_string())?;

    let mut req = client
        .post(&url)
        .header(reqwest::header::USER_AGENT, UA)
        .header(reqwest::header::ORIGIN, ORIGIN)
        .header(reqwest::header::REFERER, REFERER)
        .header(reqwest::header::ACCEPT, "application/json, text/plain, */*")
        .header(reqwest::header::ACCEPT_LANGUAGE, accept_lang)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header("x-device", X_DEVICE)
        .body(body);

    if let Some(tok) = token.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        req = req.header(reqwest::header::AUTHORIZATION, format!("Bearer {tok}"));
    }

    let res = req.send().await.map_err(|e| format!("sweettv http: {e}"))?;
    let status = res.status().as_u16();
    let text = res.text().await.map_err(|e| format!("sweettv body: {e}"))?;
    let parsed: Value = serde_json::from_str(&text).unwrap_or_else(|_| Value::String(text));
    Ok(json!({ "status": status, "body": parsed }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_sweettv_paths() {
        assert_eq!(
            build_sweettv_url("SigninService/Email.json").unwrap(),
            "https://api.sweet.tv/SigninService/Email.json"
        );
        assert_eq!(
            build_sweettv_url("/TvService/GetChannels.json").unwrap(),
            "https://api.sweet.tv/TvService/GetChannels.json"
        );
        assert!(build_sweettv_url("").is_err());
        assert!(build_sweettv_url("https://evil.example.com/x").is_err());
        assert!(build_sweettv_url("../etc/passwd").is_err());
        assert!(build_sweettv_url("foo@evil.com/bar").is_err());
    }
}
