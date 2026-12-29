//! Debug example only. Compile the private command table and startup gate verbatim.
#[cfg(debug_assertions)]
include!("../src/lib.rs");

#[cfg(not(debug_assertions))]
fn main() {
    panic!("This example requires a debug build");
}

#[cfg(debug_assertions)]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    smoke::run()
}

#[cfg(debug_assertions)]
mod smoke {
    use super::{context, handlers, local_page, manage_services, Desktop, Host};
    use std::{
        borrow::Cow,
        env,
        error::Error,
        fs,
        path::{Path, PathBuf},
        sync::Mutex,
    };
    use tauri::{
        utils::assets::{AssetKey, AssetsIter, CspHash},
        webview::NewWindowResponse,
        Assets, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Wry,
    };

    // Only two fixed resources. Tauri itself serves them on its normal app origin
    // with its own MIME types, CSP and invoke initialization.
    struct Page([(&'static str, Vec<u8>); 2]);

    impl Assets<Wry> for Page {
        fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
            self.0
                .iter()
                .find(|(name, _)| *name == key.as_ref())
                .map(|(_, bytes)| Cow::Borrowed(bytes.as_slice()))
        }

        fn iter(&self) -> Box<AssetsIter<'_>> {
            Box::new(
                self.0
                    .iter()
                    .map(|(name, bytes)| (Cow::Borrowed(*name), Cow::Borrowed(bytes.as_slice()))),
            )
        }

        fn csp_hashes(&self, _: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
            Box::new(std::iter::empty())
        }
    }

    #[derive(serde::Deserialize)]
    struct Fixture {
        first: String,
        second: String,
        directory: String,
        file: String,
        before: String,
        other: String,
        image: String,
        bytes: Vec<u8>,
    }

    // No paths from arguments, the WebView or application settings. Require the
    // runner's isolated working directory even when launched by hand.
    fn sandbox() -> Result<PathBuf, Box<dyn Error>> {
        let home = env::current_dir()?.canonicalize()?;
        let name = home
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default();
        if !name
            .strip_prefix("lifedesk-native-")
            .is_some_and(|id| id.len() == 6)
            || home.parent() != Some(env::temp_dir().canonicalize()?.as_path())
            || [
                "HOME",
                "CFFIXED_USER_HOME",
                "APPDATA",
                "LOCALAPPDATA",
                "USERPROFILE",
            ]
            .iter()
            .any(|key| {
                env::var_os(key)
                    .and_then(|v| PathBuf::from(v).canonicalize().ok())
                    .as_ref()
                    != Some(&home)
            })
        {
            return Err("Use node scripts/native-webview.mjs".into());
        }
        Ok(home)
    }

    fn fixture(home: &Path, phase: &str) -> Result<Desktop, Box<dyn Error>> {
        let sample: Fixture =
            serde_json::from_str(include_str!("../../tests/native-webview/fixture.json"))?;
        let data = home.join("library");
        if phase == "write" {
            fs::create_dir(&data)?;
        } else if !home.join("write.json").is_file()
            || data.canonicalize()? != data
            || !data.join("state.sqlite3").is_file()
        {
            return Err("Missing first-run state".into());
        }
        let desktop = Desktop::open(data)?;
        if phase == "write" {
            for (name, content) in [
                (&sample.first, &sample.before),
                (&sample.second, &sample.other),
            ] {
                desktop.register(home, Some(name))?;
                let dir = home.join(name).join(&sample.directory);
                fs::create_dir(&dir)?;
                fs::write(dir.join(&sample.file), content)?;
            }
            fs::write(
                home.join(&sample.first)
                    .join(&sample.directory)
                    .join(&sample.image),
                sample.bytes,
            )?;
        }
        let roots = desktop.storage.vault.list_vaults()?;
        if roots.len() != 2
            || [&sample.first, &sample.second].iter().any(|name| {
                !roots
                    .iter()
                    .any(|root| Path::new(&root.root) == home.join(name))
            })
        {
            return Err("Unexpected fixture roots".into());
        }
        Ok(desktop)
    }

    fn finish(window: WebviewWindow, report: PathBuf) {
        let handle = window.app_handle().clone();
        let read = "JSON.parse(document.querySelector('output').textContent)";
        if let Err(error) = window.eval_with_callback(read, move |json| {
            if !serde_json::from_str::<serde_json::Value>(&json)
                .is_ok_and(|value| value["state"].is_object() && value["error"].is_null())
            {
                eprintln!("WebView IPC failure: {json}");
                handle.exit(1);
            } else if let Err(error) = fs::write(&report, json) {
                eprintln!("Failed to write IPC report: {error}");
                handle.exit(1);
            } else {
                handle.exit(0);
            }
        }) {
            eprintln!("Failed to read IPC report: {error}");
            window.app_handle().exit(1);
        }
    }

    pub fn run() -> Result<(), Box<dyn Error>> {
        let phase = match env::args().collect::<Vec<_>>().as_slice() {
            [_, name] if name == "write" => "write",
            [_, name] if name == "restart" => "restart",
            _ => return Err("Use node scripts/native-webview.mjs".into()),
        };
        let home = sandbox()?;
        let desktop = Mutex::new(Some(fixture(&home, phase)?));
        let report = home.join(format!("{phase}.json"));
        let profile = env::current_dir()?.join(format!("browser-{phase}"));
        let mut context = context::<Wry>();
        context.set_assets(Box::new(Page([
            ("/index.html", fs::read(home.join("page/index.html"))?),
            ("/native.js", fs::read(home.join("page/native.js"))?),
        ])));
        let config = context.config_mut();
        config.identifier = "app.lifedesk.native-test".into();
        config.build.dev_url = None;
        // Skip the development override so the production policy applies unchanged.
        config.app.security.dev_csp = None;
        let mut main = config.app.windows.pop().ok_or("Missing main window")?;
        if main.label != "main"
            || !config.app.windows.is_empty()
            || config.app.security.csp.is_none()
        {
            return Err("Unexpected desktop configuration".into());
        }
        main.url = WebviewUrl::App(format!("?phase={phase}").into());
        let builder = handlers(tauri::Builder::default());
        #[cfg(target_os = "macos")]
        let builder = builder
            .enable_macos_default_menu(false)
            .activate_ignoring_other_apps(false);
        let app = builder
            .plugin(tauri_plugin_dialog::init())
            .plugin(
                tauri::plugin::Builder::<Wry>::new("local-navigation")
                    .on_navigation(|_, url| local_page(url))
                    .build(),
            )
            .manage(Host::default())
            .setup(move |app| {
                println!("{phase} · WebView {}", tauri::webview_version()?);
                WebviewWindowBuilder::from_config(app, &main)?
                    .visible(false)
                    .focused(false)
                    .focusable(false)
                    .incognito(true)
                    .data_directory(profile)
                    .devtools(false)
                    .on_new_window(|_, _| NewWindowResponse::Deny)
                    .on_download(|_, _| false)
                    .on_document_title_changed(move |window, title| match title.as_str() {
                        // The page has sent both startup requests. No extra IPC permission.
                        "native:pending" => {
                            if let Some(desktop) = desktop.lock().unwrap().take() {
                                manage_services(window.app_handle(), &desktop);
                                let _ = window.state::<Host>().ready.set(Ok(desktop));
                            }
                        }
                        "native:complete" => finish(window, report.clone()),
                        _ => {}
                    })
                    .build()?;
                Ok(())
            })
            .build(context)?;
        #[cfg(target_os = "macos")]
        let app = {
            let mut app = app;
            app.set_activation_policy(tauri::ActivationPolicy::Prohibited);
            app
        };
        app.run(|_, _| {});
        Ok(())
    }
}
