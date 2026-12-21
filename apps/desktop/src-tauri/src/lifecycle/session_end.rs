//! Native Windows session-end delivery with context ownership tied to the main window.

#![allow(unsafe_code)]

use std::{io, sync::Arc};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    UI::{
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{WM_ENDSESSION, WM_NCDESTROY, WM_QUERYENDSESSION},
    },
};

const SUBCLASS_ID: usize = 1;

/// Owns the host callback until the native window is destroyed.
struct SessionEndContext {
    on_session_end: Arc<dyn Fn() + Send + Sync>,
}

/// Attaches a confirmed-session-end callback to one native window.
pub(super) fn attach(
    window: HWND,
    on_session_end: impl Fn() + Send + Sync + 'static,
) -> io::Result<()> {
    let context = Box::into_raw(Box::new(SessionEndContext {
        on_session_end: Arc::new(on_session_end),
    }));
    if unsafe { SetWindowSubclass(window, Some(handle_message), SUBCLASS_ID, context as usize) }
        == 0
    {
        // The window takes ownership only after successful subclass registration.
        unsafe {
            drop(Box::from_raw(context));
        }
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Acknowledges queries immediately and delivers only confirmed session termination to the host.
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
                // Registration keeps this context alive through the window's final message.
                let callback = unsafe { &*(data as *const SessionEndContext) }
                    .on_session_end
                    .clone();
                // Host termination may destroy the window before this callback returns.
                callback();
            }
            0
        }
        WM_NCDESTROY => {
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
