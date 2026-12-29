#[cfg(test)]
mod command_tests;
mod commands;
mod desktop;
mod index;
mod storage;

use commands::Host;
use desktop::Desktop;
use lifedesk_vault::VaultError;
use tauri::{Manager, Runtime};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

fn error(code: &str, message: &str) -> VaultError {
    VaultError {
        code: code.to_owned(),
        message: message.to_owned(),
        batch_id: None,
    }
}

fn context<R: Runtime>() -> tauri::Context<R> {
    tauri::generate_context!()
}

fn handlers<R: Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    builder.invoke_handler(tauri::generate_handler![
        commands::desktop,
        commands::choose_vault,
        commands::backup_state,
        commands::paste_image,
        commands::search_notes,
        commands::cancel_search,
    ])
}

fn local_page(url: &tauri::Url) -> bool {
    matches!(
        (url.scheme(), url.host_str(), url.port()),
        ("tauri", Some("localhost"), None) | ("http", Some("tauri.localhost"), None)
    ) || (tauri::is_dev()
        && url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(1420))
}

pub fn run() {
    handlers(tauri::Builder::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("local-navigation")
                .on_navigation(|_, url| local_page(url))
                .build(),
        )
        .manage(Host::default())
        .setup(|app| {
            let handle = app.handle().clone();
            let ready = app.state::<Host>().ready.clone();
            tauri::async_runtime::spawn(async move {
                let path = handle.path().app_local_data_dir();
                let result = tauri::async_runtime::spawn_blocking(move || {
                    let root = path.map_err(|_| {
                        error(
                            "state",
                            "找不到本机应用数据目录，已停止写入。请检查系统权限。",
                        )
                    })?;
                    Desktop::open(root.join("library"))
                })
                .await
                .unwrap_or_else(|_| {
                    Err(error(
                        "state",
                        "初始化中断，已停止写入。请检查应用数据和备份。",
                    ))
                });
                match &result {
                    Ok(desktop) => {
                        handle.manage(desktop.storage.vault.clone());
                    }
                    Err(issue) => {
                        handle
                            .dialog()
                            .message(&issue.message)
                            .title("LifeDesk · 本机数据保护")
                            .kind(MessageDialogKind::Error)
                            .show(|_| {});
                    }
                }
                let _ = ready.set(result);
            });
            Ok(())
        })
        .run(context())
        .expect("failed to run LifeDesk");
}

#[cfg(test)]
mod tests {
    #[test]
    fn desktop_context_has_the_packaged_version_and_main_window() {
        let context = super::context::<tauri::Wry>();
        assert_eq!(
            context.package_info().version.to_string(),
            env!("CARGO_PKG_VERSION")
        );
        let windows = &context.config().app.windows;
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].label, "main");
        assert!(windows[0].visible);
    }
}
