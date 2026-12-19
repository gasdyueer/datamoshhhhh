//! Native side of the datamoshhhhh desktop shell: a minimal loopback static
//! HTTP server (std only) that serves the built frontend (`dist/`).
//!
//! Every response carries COOP/COEP (`Cross-Origin-Opener-Policy: same-origin`,
//! `Cross-Origin-Embedder-Policy: require-corp`) so the page is
//! cross-origin isolated and `SharedArrayBuffer` works for ffmpeg.wasm.
//!
//! The frontend directory is located, in order, from:
//!   1. the `DATAMOSH_DIST` environment variable;
//!   2. `dist/`, `web/` in the current directory or any of its ancestors;
//!   3. `dist/`, `web/` in the executable's directory or any of its ancestors.

use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use nsh_core::prelude::*;

/// What the nshm exports to TSX, imported from `datamoshhhhh-native`.
#[native_module("datamoshhhhh-native")]
fn native(registry: &mut Registry) {
    registry.module::<Server>();
}

static SERVER: Mutex<Option<Result<String, String>>> = Mutex::new(None);

/// The static file server for the datamoshhhhh editor.
#[module]
pub struct Server;

#[module]
impl Server {
    /// Starts the server once on a free 127.0.0.1 port and returns its URL
    /// (`http://127.0.0.1:<port>/`). On failure returns a message starting
    /// with `"error: "`; a later call retries the lookup of `dist/`.
    pub fn url() -> String {
        let mut slot = match SERVER.lock() {
            Ok(slot) => slot,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(Ok(url)) = slot.as_ref() {
            return url.clone();
        }
        let result = start();
        let text = match &result {
            Ok(url) => url.clone(),
            Err(message) => message.clone(),
        };
        *slot = Some(result);
        text
    }

    /// The directory being served (diagnostics).
    pub fn dist() -> String {
        match dist_dir() {
            Some(dir) => dir.display().to_string(),
            None => "(未找到 dist)".to_owned(),
        }
    }
}

fn start() -> Result<String, String> {
    let root = dist_dir().ok_or_else(|| {
        "error: 未找到前端 dist 目录（请先执行 vite build，或设置环境变量 DATAMOSH_DIST，或把 dist 放到 exe 同目录）".to_owned()
    })?;
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("error: 绑定 127.0.0.1 失败：{e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("error: 读取本地端口失败：{e}"))?
        .port();
    std::thread::spawn(move || {
        for connection in listener.incoming() {
            if let Ok(stream) = connection {
                let root = root.clone();
                std::thread::spawn(move || {
                    let _ = handle(stream, &root);
                });
            }
        }
    });
    Ok(format!("http://127.0.0.1:{port}/"))
}

fn dist_dir() -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("DATAMOSH_DIST") {
        let dir = PathBuf::from(dir);
        if dir.join("index.html").is_file() {
            return Some(dir);
        }
    }
    let mut starts: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        starts.push(cwd);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            starts.push(parent.to_path_buf());
        }
    }
    const RELS: [&str; 2] = ["dist", "web"];
    for start in starts {
        for ancestor in start.ancestors() {
            for rel in RELS {
                let candidate = ancestor.join(rel);
                if candidate.join("index.html").is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

/// Isolation headers, on every response (200, 206, 404, 405, 416, ...).
const ISOLATION_HEADERS: &str = "Cross-Origin-Opener-Policy: same-origin\r\nCross-Origin-Embedder-Policy: require-corp\r\nCross-Origin-Resource-Policy: same-origin\r\n";

fn handle(mut stream: TcpStream, root: &Path) -> std::io::Result<()> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(15)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));

    // Read the request headers.
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    loop {
        let n = stream.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() > 64 * 1024 {
            break;
        }
    }
    if buf.is_empty() {
        return Ok(());
    }
    let head = String::from_utf8_lossy(&buf);
    let mut lines = head.split("\r\n");
    let mut request_parts = lines.next().unwrap_or("").split_whitespace();
    let method = request_parts.next().unwrap_or("");
    let target = request_parts.next().unwrap_or("/");

    let mut range: Option<(Option<u64>, Option<u64>)> = None;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("range") {
                range = parse_range(value.trim());
            }
        }
    }

    let is_head = method == "HEAD";
    if method != "GET" && !is_head {
        return send_status(&mut stream, 405, "Method Not Allowed", b"method not allowed\n", is_head);
    }

    let raw_path = target
        .split(|c| c == '?' || c == '#')
        .next()
        .unwrap_or("/");
    let decoded = percent_decode(raw_path);
    let Some(rel) = safe_rel(&decoded) else {
        return send_status(&mut stream, 400, "Bad Request", b"bad path\n", is_head);
    };

    let mut file_path = root.join(&rel);
    if file_path.is_dir() {
        file_path = file_path.join("index.html");
    }
    let data = match fs::read(&file_path) {
        Ok(data) => data,
        Err(_) => {
            // Single-page app fallback for extension-less paths only. Serve
            // `index.html` under its own path so the MIME type is text/html
            // (otherwise WebView2 downloads `/v3` as an unknown file).
            let fallback = file_path.extension().is_none() && root.join("index.html").is_file();
            if fallback {
                file_path = root.join("index.html");
                fs::read(&file_path)?
            } else {
                return send_status(&mut stream, 404, "Not Found", b"not found\n", is_head);
            }
        }
    };
    let mime = mime_for(&file_path);
    let total = data.len() as u64;

    if let Some((first, last)) = range {
        let (start, end) = match (first, last) {
            (Some(s), Some(e)) => (s, e.min(total.saturating_sub(1))),
            (Some(s), None) => (s, total.saturating_sub(1)),
            (None, Some(n)) => (total.saturating_sub(n), total.saturating_sub(1)),
            (None, None) => (0, total.saturating_sub(1)),
        };
        if total == 0 || start > end || start >= total {
            let response = format!(
                "HTTP/1.1 416 Range Not Satisfiable\r\n{ISOLATION_HEADERS}Content-Range: bytes */{total}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            stream.write_all(response.as_bytes())?;
            return Ok(());
        }
        let slice = &data[start as usize..=end as usize];
        let header = format!(
            "HTTP/1.1 206 Partial Content\r\n{ISOLATION_HEADERS}Content-Type: {mime}\r\nContent-Length: {}\r\nContent-Range: bytes {start}-{end}/{total}\r\nAccept-Ranges: bytes\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n",
            slice.len()
        );
        stream.write_all(header.as_bytes())?;
        if !is_head {
            stream.write_all(slice)?;
        }
        return Ok(());
    }

    let header = format!(
        "HTTP/1.1 200 OK\r\n{ISOLATION_HEADERS}Content-Type: {mime}\r\nContent-Length: {total}\r\nAccept-Ranges: bytes\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(header.as_bytes())?;
    if !is_head {
        stream.write_all(&data)?;
    }
    Ok(())
}

fn send_status(
    stream: &mut TcpStream,
    code: u16,
    reason: &str,
    body: &[u8],
    is_head: bool,
) -> std::io::Result<()> {
    let header = format!(
        "HTTP/1.1 {code} {reason}\r\n{ISOLATION_HEADERS}Content-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes())?;
    if !is_head {
        stream.write_all(body)?;
    }
    Ok(())
}

/// `Range: bytes=a-b` / `bytes=a-` / `bytes=-n`.
fn parse_range(value: &str) -> Option<(Option<u64>, Option<u64>)> {
    let spec = value.strip_prefix("bytes=")?.split(',').next()?.trim();
    let (a, b) = spec.split_once('-')?;
    let a = a.trim();
    let b = b.trim();
    if a.is_empty() {
        if b.is_empty() {
            return None;
        }
        let n: u64 = b.parse().ok()?;
        if n == 0 {
            return None;
        }
        Some((None, Some(n)))
    } else {
        let start: u64 = a.parse().ok()?;
        let end = if b.is_empty() {
            None
        } else {
            Some(b.parse::<u64>().ok()?)
        };
        Some((Some(start), end))
    }
}

fn safe_rel(url_path: &str) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for segment in url_path.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".."
            || segment.contains('\\')
            || segment.contains(':')
            || segment.contains('\0')
        {
            return None;
        }
        out.push(segment);
    }
    Some(out)
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn mime_for(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "webmanifest" => "application/manifest+json",
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "svg" => "image/svg+xml",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "wasm" => "application/wasm",
        "onnx" => "application/onnx",
        "txt" => "text/plain; charset=utf-8",
        "xml" => "application/xml",
        _ => "application/octet-stream",
    }
}
