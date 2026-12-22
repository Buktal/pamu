fn main() {
    tauri_build::build();

    // `tauri-plugin-dialog` pulls in `rfd/common-controls-v6` (`TaskDialogIndirect`), while
    // `tauri_build` embeds the Common Controls v6 manifest only into binary targets. Adding the
    // manifest dependency for test targets prevents Windows `STATUS_ENTRYPOINT_NOT_FOUND` (0xc0000139)
    // when `--lib` unit test binaries retain a reference to `TaskDialogIndirect`.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        println!(
            "cargo:rustc-link-arg=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'"
        );
    }
}
