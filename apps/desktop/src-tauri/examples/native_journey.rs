//! Hidden UI regression host. The production command table and ACL stay intact.
#[cfg(debug_assertions)]
include!("../src/lib.rs");

#[cfg(debug_assertions)]
#[path = "native_journey/model.rs"]
mod model;

#[cfg(not(debug_assertions))]
fn main() {
    panic!("This example requires a debug build");
}

#[cfg(debug_assertions)]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    journey::run()
}

#[cfg(debug_assertions)]
mod journey {
    use super::{context, handlers, local_page, manage_services, model, Desktop, Host};
    use std::{
        borrow::Cow,
        collections::HashMap,
        env,
        error::Error,
        fs,
        path::{Path, PathBuf},
        sync::atomic::{AtomicUsize, Ordering},
    };
    use tauri::{
        utils::assets::{AssetKey, AssetsIter, CspHash},
        webview::NewWindowResponse,
        Assets, Manager, WebviewWindow, WebviewWindowBuilder, WindowEvent, Wry,
    };

    const SAMPLE: &str = include_str!("../../tests/native-journey/fixture.json");
    const USAGE: &str = "Use node scripts/native-journey.mjs";

    // Snapshot the normal Vite output, including lazy chunks. No URL reaches fs.
    struct Page(HashMap<String, Vec<u8>>);

    impl Page {
        fn load(base: &Path) -> std::io::Result<Self> {
            let mut assets =
                HashMap::from([("/index.html".into(), fs::read(base.join("index.html"))?)]);
            for entry in fs::read_dir(base.join("assets"))? {
                let entry = entry?;
                if entry.file_type()?.is_file() {
                    let key = format!("/assets/{}", entry.file_name().to_string_lossy());
                    assets.insert(key, fs::read(entry.path())?);
                }
            }
            Ok(Self(assets))
        }
    }

    impl Assets<Wry> for Page {
        fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
            self.0
                .get(key.as_ref())
                .map(|bytes| Cow::Borrowed(bytes.as_slice()))
        }
        fn iter(&self) -> Box<AssetsIter<'_>> {
            Box::new(self.0.iter().map(|(name, bytes)| {
                (
                    Cow::Borrowed(name.as_str()),
                    Cow::Borrowed(bytes.as_slice()),
                )
            }))
        }
        fn csp_hashes(&self, _: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
            Box::new(std::iter::empty())
        }
    }

    fn sandbox() -> Result<PathBuf, Box<dyn Error>> {
        let home = env::current_dir()?.canonicalize()?;
        let suffix = home
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_prefix("lifedesk-journey-"));
        if !suffix.is_some_and(|id| id.len() == 6)
            || home.parent() != Some(env::temp_dir().canonicalize()?.as_path())
        {
            return Err(USAGE.into());
        }
        for key in [
            "HOME",
            "CFFIXED_USER_HOME",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
        ] {
            if PathBuf::from(env::var_os(key).ok_or(USAGE)?).canonicalize()? != home {
                return Err(USAGE.into());
            }
        }
        Ok(home)
    }

    #[derive(serde::Deserialize)]
    struct Sample {
        vault: String,
        first: String,
        second: String,
        morning: String,
        evening: String,
        turns: [model::Turn; 2],
    }

    fn open(home: &Path, phase: &str, s: &Sample) -> Result<Desktop, Box<dyn Error>> {
        let library = home.join("library");
        let root = home.join(&s.vault);
        let previous = match phase {
            "restart" => Some("write"),
            "review" => Some("chat"),
            "commit" => Some("review"),
            "resume" => Some("commit"),
            _ => None,
        };
        if let Some(previous) = previous {
            if !home.join(format!("{previous}.closed")).is_file()
                || library.canonicalize()? != library
                || !library.join("state.sqlite3").is_file()
            {
                return Err("Expected the prior process to finish".into());
            }
        } else {
            fs::create_dir(&library)?;
        }
        let desktop = Desktop::open(library)?;
        if previous.is_none() {
            desktop.register(home, Some(&s.vault))?;
            fs::write(root.join(&s.first), format!("{}\n", s.morning))?;
            fs::write(root.join(&s.second), format!("{}\n", s.evening))?;
        }
        let roots = desktop.storage.vault.list_vaults()?;
        if roots.len() != 1 || Path::new(&roots[0].root) != root || root.canonicalize()? != root {
            return Err("Unexpected vault".into());
        }
        Ok(desktop)
    }

    fn on_title(
        window: WebviewWindow,
        title: &str,
        phase: &str,
        report: &Path,
    ) -> tauri::Result<()> {
        if let Some(step) = title.strip_prefix("journey:step:") {
            println!("  {step}");
        } else if let Some(message) = title.strip_prefix("journey:error:") {
            eprintln!("Journey failed: {message}");
            window.app_handle().exit(1);
        } else if title == "journey:close" {
            // This emits CloseRequested. Only the real React exit flow may destroy the window.
            window.close()?;
        } else if title == "journey:report" {
            let view = window.clone();
            let report = report.to_owned();
            let confirm = phase == "write";
            window.eval_with_callback(
                "JSON.parse(document.documentElement.dataset.journey)",
                move |json| {
                    let result =
                        fs::write(&report, json)
                            .map_err(tauri::Error::Io)
                            .and_then(|_| {
                                if confirm {
                                    view.eval("window.dispatchEvent(new Event('journey:recorded'))")
                                } else {
                                    view.close()
                                }
                            });
                    if let Err(error) = result {
                        eprintln!("Could not finish journey: {error}");
                        view.app_handle().exit(1);
                    }
                },
            )?;
        }
        Ok(())
    }

    pub fn run() -> Result<(), Box<dyn Error>> {
        let args = env::args().skip(1).collect::<Vec<_>>();
        let frames = args.last().is_some_and(|a| a == "--frames");
        let phase = ["write", "restart", "chat", "review", "commit", "resume"]
            .into_iter()
            .find(|p| args.first().is_some_and(|a| a == p))
            .ok_or(USAGE)?;
        let chat = !matches!(phase, "write" | "restart");
        if args.len() != 1 + usize::from(frames)
            || (frames
                && (chat
                    || env::var("GITHUB_ACTIONS").as_deref() != Ok("true")
                    || env::var("RUNNER_ENVIRONMENT").as_deref() != Ok("github-hosted")))
        {
            return Err(USAGE.into());
        }
        let home = sandbox()?;
        let sample = serde_json::from_str(SAMPLE)?;
        let desktop = open(&home, phase, &sample)?;
        let mut context = context::<Wry>();
        context.set_assets(Box::new(Page::load(&home.join("page"))?));
        let config = context.config_mut();
        config.identifier = "app.lifedesk.journey-test".into();
        config.build.dev_url = None;
        config.app.security.dev_csp = None;
        let mut main = config.app.windows.pop().ok_or("No main window")?;
        if main.label != "main"
            || !config.app.windows.is_empty()
            || config.app.security.csp.is_none()
        {
            return Err("Unexpected desktop configuration".into());
        }
        // A hidden WKWebView may suspend even the app's search debounce and our timeout.
        // Keep JS scheduled in this test window without replacing timers or animation frames.
        if !frames {
            main.background_throttling =
                Some(tauri::utils::config::BackgroundThrottlingPolicy::Disabled);
        }
        let driver = fs::read_to_string(home.join("driver.js"))?;
        let script = format!("(()=>{{{driver}\njourney('{phase}',{frames},{SAMPLE});}})()");
        let profile = env::current_dir()?.join(format!("browser-{phase}"));
        let report = home.join(format!("{phase}.json"));
        let builder = if chat {
            model::builder(phase, sample.turns)
        } else {
            handlers(tauri::Builder::default())
        };
        #[cfg(target_os = "macos")]
        let builder = builder
            .enable_macos_default_menu(false)
            .activate_ignoring_other_apps(false);
        let requests = AtomicUsize::new(0);
        let app = builder
            .plugin(tauri_plugin_dialog::init())
            .plugin(
                tauri::plugin::Builder::<Wry>::new("local-navigation")
                    .on_navigation(|_, url| local_page(url))
                    .build(),
            )
            .manage(Host::default())
            .setup(move |app| {
                if !chat {
                    manage_services(app.handle(), &desktop);
                }
                let _ = app.state::<Host>().ready.set(Ok(desktop));
                println!("{phase} · WebView {}", tauri::webview_version()?);
                WebviewWindowBuilder::from_config(app, &main)?
                    .visible(frames)
                    .focused(frames)
                    .focusable(frames)
                    .incognito(true)
                    .data_directory(profile)
                    .devtools(false)
                    .on_new_window(|_, _| NewWindowResponse::Deny)
                    .on_download(|_, _| false)
                    .initialization_script(script)
                    .on_document_title_changed(move |window, title| {
                        let app = window.app_handle().clone();
                        if let Err(error) = on_title(window, &title, phase, &report) {
                            eprintln!("Journey event error: {error}");
                            app.exit(1);
                        }
                    })
                    .build()?;
                Ok(())
            })
            .on_window_event(move |window, event| {
                if window.label() != "main" {
                    return;
                }
                match event {
                    WindowEvent::CloseRequested { .. } => {
                        requests.fetch_add(1, Ordering::Relaxed);
                    }
                    WindowEvent::Destroyed => {
                        if chat && !window.state::<model::Script>().complete() {
                            eprintln!("Unexpected number of model requests during {phase}");
                            return;
                        }
                        let count = requests.load(Ordering::Relaxed);
                        if let Err(error) =
                            fs::write(home.join(format!("{phase}.closed")), count.to_string())
                        {
                            eprintln!("Cannot record window destruction: {error}");
                        }
                    }
                    _ => {}
                }
            })
            .build(context)?;
        #[cfg(target_os = "macos")]
        let app = {
            let mut app = app;
            if !frames {
                app.set_activation_policy(tauri::ActivationPolicy::Prohibited);
            }
            app
        };
        app.run(|_, _| {});
        Ok(())
    }
}
