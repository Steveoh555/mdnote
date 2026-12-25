use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use tauri::{http, AppHandle, Emitter, Manager, Runtime, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_fs::FsExt;

/// File to open: from the command line (double-click), or one that arrived before the page
/// was ready to listen. Once the page has asked for it, later files go out as events.
#[derive(Default)]
struct Launch(Mutex<(Option<String>, bool)>);

/// Folders of the documents opened so far; their images may be shown (see `docimg` below).
#[derive(Default)]
struct ImageDirs(Mutex<Vec<PathBuf>>);

const DOCUMENTS: [&str; 12] = ["md", "markdown", "mdown", "mkd", "mkdn", "mdx", "mdc", "qmd", "rmd", "txt", "text", "log"];

fn has_ext(path: &Path, allowed: &[&str]) -> bool {
    path.extension().and_then(|e| e.to_str()).is_some_and(|e| allowed.iter().any(|a| a.eq_ignore_ascii_case(e)))
}

fn file_arg(args: &[String], cwd: &str) -> Option<String> {
    args.iter()
        .skip(1)
        .find(|a| !a.starts_with('-'))
        .map(|a| Path::new(cwd).join(a).to_string_lossy().into_owned())
}

/// Let the page read and write one document the user chose, and show the images next to it.
fn allow<R: Runtime>(app: &AppHandle<R>, path: &str) {
    if let Err(e) = app.fs_scope().allow_file(path) {
        eprintln!("fs scope: {e}");
    }
    if let Some(dir) = Path::new(path).parent() {
        let state = app.state::<ImageDirs>();
        let mut dirs = state.0.lock().unwrap();
        if !dirs.iter().any(|d| d == dir) {
            dirs.push(dir.to_path_buf());
        }
    }
}

/// A file handed over by the system: show it now, or keep it until the page asks.
fn open_from_system<R: Runtime>(app: &AppHandle<R>, path: String) {
    allow(app, &path);
    let state = app.state::<Launch>();
    let mut launch = state.0.lock().unwrap();
    if launch.1 {
        let _ = app.emit("open-file", path);
    } else {
        launch.0 = Some(path);
    }
}

/// Recent and dropped documents. The page names the path, so only document files qualify:
/// even a hijacked page could not reach keys, browser data or programs this way.
#[tauri::command]
fn allow_path(app: AppHandle, path: String) -> Result<(), String> {
    if !has_ext(Path::new(&path), &DOCUMENTS) {
        return Err("not a document file".into());
    }
    allow(&app, &path);
    Ok(())
}

#[tauri::command]
fn launch_file(app: AppHandle, state: State<Launch>) -> Option<String> {
    let mut launch = state.0.lock().unwrap();
    launch.1 = true;
    let path = launch.0.take();
    if let Some(p) = &path {
        allow(&app, p);
    }
    path
}

/// Markdown files under `root` as relative paths; hidden folders and node_modules are skipped.
#[tauri::command(async)]
fn list_folder(root: PathBuf) -> Result<Vec<String>, String> {
    std::fs::read_dir(&root).map_err(|e| e.to_string())?;
    let mut files = Vec::new();
    let mut folders = vec![(root.clone(), 0)];
    while let Some((dir, depth)) = folders.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Ok(kind) = entry.file_type() else { continue };
            if name.to_string_lossy().starts_with('.') || name == "node_modules" {
                continue;
            }
            let path = entry.path();
            if kind.is_dir() {
                if depth < 4 {
                    folders.push((path, depth + 1));
                }
            } else if has_ext(&path, &["md", "markdown", "mdx"]) {
                if let Ok(rel) = path.strip_prefix(&root) {
                    files.push(rel.to_string_lossy().into_owned());
                }
            }
        }
    }
    Ok(files)
}

/// The image a document may show: a picture inside the folder of an opened document. The
/// folder comparison comes before any disk access, because merely looking at a path like
/// `\\server\share` makes Windows sign in to that server with the user's credentials.
fn image_file(dirs: &[PathBuf], raw: &str) -> Option<(PathBuf, &'static str)> {
    let path = Path::new(raw);
    let climbs = path.components().any(|c| c == Component::ParentDir);
    if climbs || !dirs.iter().any(|d| path.starts_with(d)) {
        return None;
    }
    let mime = match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        _ => return None,
    };
    // A link inside the folder must not lead out of it.
    let real = path.canonicalize().ok()?;
    dirs.iter().any(|d| d.canonicalize().is_ok_and(|d| real.starts_with(d))).then_some((real, mime))
}

fn image_response(dirs: &[PathBuf], raw: &str) -> http::Response<Vec<u8>> {
    let found = image_file(dirs, raw).and_then(|(path, mime)| Some((std::fs::read(path).ok()?, mime)));
    let mut response = http::Response::new(Vec::new());
    match found {
        Some((bytes, mime)) => {
            *response.body_mut() = bytes;
            response.headers_mut().insert(http::header::CONTENT_TYPE, http::HeaderValue::from_static(mime));
            response.headers_mut().insert(http::header::X_CONTENT_TYPE_OPTIONS, http::HeaderValue::from_static("nosniff"));
        }
        None => *response.status_mut() = http::StatusCode::NOT_FOUND,
    }
    response
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let cwd = std::env::current_dir().unwrap_or_default();
    let launch = file_arg(&std::env::args().collect::<Vec<_>>(), &cwd.to_string_lossy());

    tauri::Builder::default()
        // Must be registered first: a second launch (e.g. double-clicking another
        // file) forwards its arguments to the running window instead of opening a new one.
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            if let Some(path) = file_arg(&args, &cwd) {
                open_from_system(app, path);
            }
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .manage(Launch(Mutex::new((launch, false))))
        .manage(ImageDirs::default())
        .register_asynchronous_uri_scheme_protocol("docimg", |ctx, request, responder| {
            let dirs = ctx.app_handle().state::<ImageDirs>().0.lock().unwrap().clone();
            let raw = percent_encoding::percent_decode_str(request.uri().path().trim_start_matches('/'))
                .decode_utf8_lossy()
                .into_owned();
            std::thread::spawn(move || responder.respond(image_response(&dirs, &raw)));
        })
        .setup(|app| {
            // The window is built here (not in tauri.conf.json) so it can carry a navigation
            // guard: the main webview may only show the app itself. Links in documents are
            // opened in the system browser from JS; anything else (e.g. an SVG <a target=_self>
            // inside a Mermaid diagram) must not replace the app with a remote page.
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("app/index.html".into()))
                .title("MDnote")
                .inner_size(1280.0, 820.0)
                .min_inner_size(720.0, 480.0)
                .center()
                .on_navigation(|url| {
                    matches!(url.scheme(), "tauri" | "http" | "https")
                        && (url.host_str() == Some("tauri.localhost")
                            || (url.scheme() == "tauri" || cfg!(debug_assertions)) && url.host_str() == Some("localhost"))
                })
                .build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![launch_file, allow_path, list_folder])
        .build(tauri::generate_context!())
        .expect("error while building MDnote")
        .run(|app, event| {
            // macOS delivers "open with" files as an event instead of an argument.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = event {
                if let Some(path) = urls.iter().filter_map(|u| u.to_file_path().ok()).next() {
                    open_from_system(app, path.to_string_lossy().into_owned());
                }
            }
            #[cfg(not(target_os = "macos"))]
            {
                let _ = (app, event);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn images_only_from_document_folders() {
        let dir = std::env::temp_dir().join("mdnote-image-test");
        std::fs::create_dir_all(dir.join("img")).unwrap();
        std::fs::write(dir.join("img").join("a.PNG"), b"x").unwrap();
        std::fs::write(dir.join("secret.txt"), b"x").unwrap();
        let dirs = [dir.clone()];
        let at = |rel: &str| dir.join(rel).to_string_lossy().into_owned();
        assert_eq!(image_file(&dirs, &at("img/a.PNG")).unwrap().1, "image/png");
        assert!(image_file(&dirs, &at("secret.txt")).is_none(), "not a picture");
        assert!(image_file(&dirs, &at("img/../img/a.PNG")).is_none(), "climbing path");
        assert!(image_file(&dirs, r"\\server\share\a.png").is_none(), "network path");
        assert!(image_file(&dirs, r"\\?\UNC\server\share\a.png").is_none(), "network path, verbatim");
        assert!(image_file(&[], &at("img/a.PNG")).is_none(), "no document open");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn page_may_only_add_documents() {
        assert!(has_ext(Path::new(r"C:\a\notes.MD"), &DOCUMENTS));
        for p in [r"C:\Users\a\.ssh\id_rsa", r"C:\a\run.bat", r"C:\a\x.md.exe", r"C:\a\Cookies"] {
            assert!(!has_ext(Path::new(p), &DOCUMENTS), "{p}");
        }
    }

    #[test]
    fn folder_listing_skips_hidden_and_modules() {
        let dir = std::env::temp_dir().join("mdnote-list-test");
        for f in ["a.md", "b.txt", "sub/c.markdown", ".git/d.md", "node_modules/e.md"] {
            let p = dir.join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, b"x").unwrap();
        }
        let mut files = list_folder(dir.clone()).unwrap();
        files.sort();
        assert_eq!(files, ["a.md".to_string(), Path::new("sub").join("c.markdown").to_string_lossy().into_owned()]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn relative_file_argument_uses_the_callers_folder() {
        let args = ["mdnote".to_string(), "--flag".to_string(), "notes.md".to_string()];
        assert_eq!(file_arg(&args, "base").unwrap(), Path::new("base").join("notes.md").to_string_lossy());
    }
}
