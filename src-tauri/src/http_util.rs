use std::time::Duration;

/// Reads an HTTP response body incrementally up to `max_bytes` within `timeout`, preventing unbounded OOM.
pub(crate) async fn read_body_capped(
    mut resp: reqwest::Response,
    max_bytes: usize,
    timeout: Duration,
) -> Result<Vec<u8>, &'static str> {
    if let Some(cl) = resp.content_length() {
        if cl as usize > max_bytes {
            return Err("Response body exceeds size limit");
        }
    }
    let deadline = tokio::time::Instant::now() + timeout;
    let init_cap = resp
        .content_length()
        .map(|n| (n as usize).min(max_bytes).min(64 * 1024))
        .unwrap_or(0);
    let mut buf = Vec::with_capacity(init_cap);
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return Err("Response body read timed out");
        }
        match tokio::time::timeout(deadline - now, resp.chunk()).await {
            Ok(Ok(Some(chunk))) => {
                if buf.len().saturating_add(chunk.len()) > max_bytes {
                    return Err("Response body exceeds size limit");
                }
                buf.extend_from_slice(&chunk);
            }
            Ok(Ok(None)) => return Ok(buf),
            Ok(Err(_)) => return Err("Response body read failed"),
            Err(_) => return Err("Response body read timed out"),
        }
    }
}

pub(crate) async fn read_text_capped(
    resp: reqwest::Response,
    max_bytes: usize,
    timeout: Duration,
) -> Result<String, &'static str> {
    let bytes = read_body_capped(resp, max_bytes, timeout).await?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

pub(crate) async fn read_json_capped<T: serde::de::DeserializeOwned>(
    resp: reqwest::Response,
    max_bytes: usize,
    timeout: Duration,
) -> Result<T, String> {
    let bytes = read_body_capped(resp, max_bytes, timeout).await.map_err(String::from)?;
    serde_json::from_slice(&bytes).map_err(|e| format!("Invalid JSON response: {e}"))
}

pub(crate) fn enc_query(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.trim().as_bytes()).collect()
}
