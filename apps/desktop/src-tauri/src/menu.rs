use tauri::{
    menu::{AboutMetadata, Menu, MenuItem, SubmenuBuilder, WINDOW_SUBMENU_ID},
    Builder, Manager, Runtime,
};

// AppKit's default Quit terminates the application directly, and Close Window
// consumes Cmd+W before the workbench can close a tab. Route both menu actions
// through the same cancellable close request as the window's close button.
const QUIT: &str = "quit-lifedesk";
const CLOSE: &str = "close-main";

pub fn install<R: Runtime>(builder: Builder<R>) -> Builder<R> {
    builder
        .menu(|app| {
            let quit = MenuItem::with_id(app, QUIT, "退出知行空间", true, Some("Cmd+Q"))?;
            let close = MenuItem::with_id(app, CLOSE, "关闭窗口", true, Some("Cmd+Shift+W"))?;
            let application = SubmenuBuilder::new(app, "LifeDesk")
                .about_with_text(
                    "关于知行空间",
                    Some(AboutMetadata {
                        name: Some("LifeDesk · 知行空间".into()),
                        version: Some(app.package_info().version.to_string()),
                        ..Default::default()
                    }),
                )
                .separator()
                .services_with_text("服务")
                .separator()
                .hide_with_text("隐藏知行空间")
                .hide_others_with_text("隐藏其他应用")
                .separator()
                .item(&quit)
                .build()?;
            let edit = SubmenuBuilder::new(app, "编辑")
                .undo_with_text("撤销")
                .redo_with_text("重做")
                .separator()
                .cut_with_text("剪切")
                .copy_with_text("复制")
                .paste_with_text("粘贴")
                .select_all_with_text("全选")
                .build()?;
            let view = SubmenuBuilder::new(app, "显示")
                .fullscreen_with_text("切换全屏")
                .build()?;
            let window = SubmenuBuilder::with_id(app, WINDOW_SUBMENU_ID, "窗口")
                .minimize_with_text("最小化")
                .maximize_with_text("缩放")
                .separator()
                .item(&close)
                .build()?;
            Menu::with_items(app, &[&application, &edit, &view, &window])
        })
        .on_menu_event(|app, event| {
            if matches!(event.id().as_ref(), QUIT | CLOSE) {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.close();
                }
            }
        })
}
