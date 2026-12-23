//! Host OS boundary primitives for the desktop shell: Windows confirmed session-end subclassing,
//! last-resort native Windows fatal dialogs, and Unix soft file-descriptor limit elevation.
//! Centralizing all platform FFI here allows every other workspace crate to `forbid(unsafe_code)`.

#[cfg(windows)]
mod windows_host {
    use std::{io, sync::Arc};
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        UI::{
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{
                MB_ICONERROR, MB_OK, MessageBoxW, WM_ENDSESSION, WM_NCDESTROY, WM_QUERYENDSESSION,
            },
        },
    };

    const SUBCLASS_ID: usize = 1;

    /// Owns the host callback until the native window is destroyed.
    struct SessionEndContext {
        on_session_end: Arc<dyn Fn() + Send + Sync>,
    }

    /// Attaches a confirmed-session-end callback to one native Windows window handle.
    #[expect(
        unsafe_code,
        reason = "Win32 SetWindowSubclass registers a native window procedure and callback pointer"
    )]
    pub fn attach_window_session_end(
        window_handle: isize,
        on_session_end: impl Fn() + Send + Sync + 'static,
    ) -> io::Result<()> {
        let window = window_handle as HWND;
        let context = Box::into_raw(Box::new(SessionEndContext {
            on_session_end: Arc::new(on_session_end),
        }));
        // SAFETY: `context` is owned by the subclass registration until `WM_NCDESTROY` or failure below.
        if unsafe { SetWindowSubclass(window, Some(handle_message), SUBCLASS_ID, context as usize) }
            == 0
        {
            // SAFETY: Registration failed so the window never took ownership of `context`.
            unsafe {
                drop(Box::from_raw(context));
            }
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    /// Presents a last-resort modal native Windows error dialog when no Tauri `AppHandle` exists.
    #[expect(
        unsafe_code,
        reason = "Win32 MessageBoxW requires passing null-terminated UTF-16 buffer pointers"
    )]
    pub fn show_fatal_error_dialog(title: &str, body: &str) {
        let title_wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
        let body_wide: Vec<u16> = body.encode_utf16().chain(std::iter::once(0)).collect();
        // SAFETY: Both pointers reference valid null-terminated UTF-16 buffers for the call duration.
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                body_wide.as_ptr(),
                title_wide.as_ptr(),
                MB_OK | MB_ICONERROR,
            );
        }
    }

    /// Acknowledges queries immediately and delivers only confirmed session termination to the host.
    #[expect(
        unsafe_code,
        reason = "Win32 subclass callback dereferences registered context and forwards to DefSubclassProc"
    )]
    unsafe extern "system" fn handle_message(
        window: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        data: usize,
    ) -> LRESULT {
        match message {
            WM_QUERYENDSESSION => 1,
            WM_ENDSESSION => {
                if wparam != 0 {
                    // SAFETY: Registration keeps this context alive through `WM_NCDESTROY`.
                    let callback = unsafe { &*(data as *const SessionEndContext) }
                        .on_session_end
                        .clone();
                    // Host termination may destroy the window before this callback returns.
                    callback();
                }
                0
            }
            WM_NCDESTROY => {
                // SAFETY: Removing the subclass and reclaiming `data` happens once on final destruction.
                unsafe {
                    RemoveWindowSubclass(window, Some(handle_message), SUBCLASS_ID);
                }
                let result = unsafe { DefSubclassProc(window, message, wparam, lparam) };
                unsafe {
                    drop(Box::from_raw(data as *mut SessionEndContext));
                }
                result
            }
            _ => unsafe { DefSubclassProc(window, message, wparam, lparam) },
        }
    }
}

#[cfg(windows)]
pub use windows_host::{attach_window_session_end, show_fatal_error_dialog};

#[cfg(unix)]
mod unix_host {
    use std::io;

    /// Target soft file-descriptor ceiling raised during desktop host startup.
    const TARGET_SOFT_NOFILE: u64 = 10_240;

    /// Chooses the descriptor target within the hard ceiling while preserving an already higher soft limit.
    pub fn file_descriptor_target(current: u64, hard: u64) -> u64 {
        current.max(hard.min(TARGET_SOFT_NOFILE))
    }

    /// Raises the Unix soft descriptor limit without changing the OS hard limit or lowering an existing limit.
    #[expect(
        unsafe_code,
        reason = "POSIX getrlimit/setrlimit are C FFI syscalls with no safe Rust std wrapper"
    )]
    pub fn raise_file_descriptor_limit() -> io::Result<()> {
        let mut limit = std::mem::MaybeUninit::<libc::rlimit>::uninit();
        // SAFETY: `limit` is a valid out-pointer for `RLIMIT_NOFILE`.
        if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, limit.as_mut_ptr()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: `getrlimit` initialized both integer fields on success.
        let mut limit = unsafe { limit.assume_init() };
        let current = u64::from(limit.rlim_cur);
        let hard = u64::from(limit.rlim_max);
        let target = file_descriptor_target(current, hard);
        if target == current {
            return Ok(());
        }
        let Ok(target_rlim) = libc::rlim_t::try_from(target) else {
            return Ok(());
        };
        limit.rlim_cur = target_rlim;
        // SAFETY: `limit` holds a valid `rlimit` structure with `rlim_cur <= rlim_max`.
        if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

#[cfg(unix)]
pub use unix_host::{file_descriptor_target, raise_file_descriptor_limit};
