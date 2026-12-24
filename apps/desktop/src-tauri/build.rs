use std::{
    fs::{self, OpenOptions},
    io::ErrorKind,
    path::Path,
    time::SystemTime,
};

// Ensures Tauri resource paths exist during debug builds without touching release bundles
// or overwriting an already-built `claude-bridge.mjs` artifact.
fn ensure_debug_resource_stubs() {
    if std::env::var("PROFILE").as_deref() != Ok("debug") {
        return;
    }
    let manifest_dir =
        std::env::var_os("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR must be set by Cargo");
    let Some(desktop_dir) = Path::new(&manifest_dir).parent() else {
        panic!("apps/desktop/src-tauri must reside under apps/desktop");
    };
    let dist_dir = desktop_dir.join("dist");
    let providers_dir = desktop_dir.join(".stage").join("providers");
    fs::create_dir_all(&dist_dir).expect("create debug apps/desktop/dist stub directory");
    fs::create_dir_all(&providers_dir)
        .expect("create debug apps/desktop/.stage/providers stub directory");
    let bridge_stub = providers_dir.join("claude-bridge.mjs");
    match OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&bridge_stub)
    {
        Ok(file) => {
            // Backdate empty stubs to UNIX epoch so `mise` freshness checks never skip
            // replacing a stub with the real compiled bridge bundle.
            file.set_modified(SystemTime::UNIX_EPOCH)
                .unwrap_or_else(|err| {
                    panic!(
                        "failed to backdate debug Claude bridge stub at {}: {err}",
                        bridge_stub.display()
                    )
                });
        }
        Err(err) if err.kind() == ErrorKind::AlreadyExists => {}
        Err(err) => panic!(
            "failed to create debug Claude bridge stub at {}: {err}",
            bridge_stub.display()
        ),
    }
}

fn main() {
    ensure_debug_resource_stubs();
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
