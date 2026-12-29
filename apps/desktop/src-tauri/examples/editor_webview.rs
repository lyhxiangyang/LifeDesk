//! Native host for scripts/editor-webview.mjs. Cargo never links this example into LifeDesk.
use std::{collections::HashMap, env, error::Error, fs, path::Path};
use tauri::{
    http::Response, webview::NewWindowResponse, Manager, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
                   img-src blob:; base-uri 'none'; form-action 'none'";
const READ_REPORT: &str = r#"({
    complete: document.querySelector("output").dataset.complete,
    results: document.querySelector("output").textContent,
    times: window.editTimes ?? [],
    timing: window.editTiming ?? null,
    visibility: document.visibilityState
})"#;

// Serve a snapshot of the Vite build. No server, filesystem lookup by URL or app commands.
fn bundle() -> std::io::Result<HashMap<String, (&'static str, Vec<u8>)>> {
    let dist = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../packages/editor/tests/dist");
    let mut files = HashMap::from([(
        "/".into(),
        (
            "text/html; charset=utf-8",
            fs::read(dist.join("index.html"))?,
        ),
    )]);
    for file in fs::read_dir(dist.join("assets"))? {
        let file = file?;
        if !file.file_type()?.is_file() {
            continue;
        }
        let mime = match file.path().extension().and_then(|s| s.to_str()) {
            Some("js") => "text/javascript",
            Some("css") => "text/css",
            _ => continue,
        };
        files.insert(
            format!("/assets/{}", file.file_name().to_string_lossy()),
            (mime, fs::read(file.path())?),
        );
    }
    Ok(files)
}

// A fixed read on completion works even when a hidden engine has suspended rAF.
fn on_title(window: WebviewWindow, title: &str, report: &Path) {
    if let Some(name) = title.strip_prefix("editor-test:running ") {
        println!("Running {name}");
    }
    if title != "editor-test:complete" {
        return;
    }
    let app = window.app_handle().clone();
    let report = report.to_owned();
    if let Err(error) =
        window.eval_with_callback(READ_REPORT, move |data| match fs::write(&report, data) {
            Ok(()) => app.exit(0),
            Err(error) => {
                eprintln!("Cannot write test results: {error}");
                app.exit(1);
            }
        })
    {
        eprintln!("Cannot read test results: {error}");
        window.app_handle().exit(1);
    }
}

fn main() -> Result<(), Box<dyn Error>> {
    let home = env::var_os("LD_EDITOR_TEST_DIR").ok_or("run scripts/editor-webview.mjs")?;
    let home = Path::new(&home);
    let report = home.join("result.json");
    let profile = home.join("webview");
    let visible = env::args().nth(1).as_deref() == Some("--frames");
    if visible
        && (env::var("GITHUB_ACTIONS").as_deref() != Ok("true")
            || env::var("RUNNER_ENVIRONMENT").as_deref() != Ok("github-hosted"))
    {
        return Err("visible tests require a hosted runner".into());
    }
    let query = if visible { "run&frames" } else { "run" };
    let url = format!("editor://localhost/?{query}");
    let files = bundle()?;
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    context.config_mut().build.dev_url = None;
    context.config_mut().identifier = "app.lifedesk.editor-test".into();
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder
        .enable_macos_default_menu(false)
        .activate_ignoring_other_apps(false);
    let app = builder
        .register_uri_scheme_protocol("editor", move |_ctx, request| {
            let response = Response::builder().header("Content-Security-Policy", CSP);
            match files.get(request.uri().path()) {
                Some((mime, bytes)) => response.header("Content-Type", *mime).body(bytes.clone()),
                None => response.status(404).body(Vec::new()),
            }
            .unwrap()
        })
        .setup(move |app| {
            println!("Native editor test · WebView {}", tauri::webview_version()?);
            let page = WebviewUrl::CustomProtocol(url.parse()?);
            // WebView2 maps custom protocols onto http://<scheme>.localhost.
            let allowed = if cfg!(windows) {
                format!("http://editor.localhost/?{query}")
            } else {
                url
            };
            WebviewWindowBuilder::new(app, "editor-test", page)
                .title("Editor regression test")
                .inner_size(1100., 760.)
                .visible(visible)
                .focused(visible)
                .focusable(visible)
                .incognito(true)
                .data_directory(profile)
                .devtools(false)
                .on_navigation(move |next| next.as_str() == allowed)
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .on_download(|_, _| false)
                .on_document_title_changed(move |window, title| on_title(window, &title, &report))
                .build()?;
            Ok(())
        })
        .build(context)?;
    #[cfg(target_os = "macos")]
    let app = {
        let mut app = app;
        if !visible {
            app.set_activation_policy(tauri::ActivationPolicy::Prohibited);
        }
        app
    };
    app.run(|_, _| {});
    Ok(())
}
