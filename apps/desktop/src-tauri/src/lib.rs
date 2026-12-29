fn context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .run(context())
        .expect("failed to run LifeDesk");
}

#[cfg(test)]
mod tests {
    #[test]
    fn desktop_context_has_the_packaged_version_and_main_window() {
        let context = super::context();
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
