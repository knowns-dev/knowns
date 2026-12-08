#![cfg(windows)]

use std::ffi::{c_void, OsStr};
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use crate::transport::DaemonStream;

type Handle = *mut c_void;
type Bool = i32;

const INVALID_HANDLE_VALUE: Handle = -1isize as Handle;

const PIPE_ACCESS_DUPLEX: u32 = 0x0000_0003;
const FILE_FLAG_FIRST_PIPE_INSTANCE: u32 = 0x0008_0000;
const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;

const PIPE_TYPE_BYTE: u32 = 0x0000_0000;
const PIPE_READMODE_BYTE: u32 = 0x0000_0000;
const PIPE_WAIT: u32 = 0x0000_0000;
const PIPE_REJECT_REMOTE_CLIENTS: u32 = 0x0000_0008;
const PIPE_UNLIMITED_INSTANCES: u32 = 255;

const ERROR_ACCESS_DENIED: u32 = 5;
const ERROR_PIPE_CONNECTED: u32 = 535;
const ERROR_IO_PENDING: u32 = 997;
const STILL_ACTIVE: u32 = 259;

const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const WAIT_OBJECT_0: u32 = 0x0000_0000;
const INFINITE: u32 = 0xFFFF_FFFF;
const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;

#[repr(C)]
struct Overlapped {
    internal: usize,
    internal_high: usize,
    offset: u32,
    offset_high: u32,
    h_event: Handle,
}

#[link(name = "kernel32")]
extern "system" {
    fn CreateNamedPipeW(
        lp_name: *const u16,
        dw_open_mode: u32,
        dw_pipe_mode: u32,
        n_max_instances: u32,
        n_out_buffer_size: u32,
        n_in_buffer_size: u32,
        n_default_time_out: u32,
        lp_security_attributes: *const c_void,
    ) -> Handle;

    fn ConnectNamedPipe(h_named_pipe: Handle, lp_overlapped: *mut Overlapped) -> Bool;
    fn CreateEventW(
        lp_event_attributes: *const c_void,
        b_manual_reset: Bool,
        b_initial_state: Bool,
        lp_name: *const u16,
    ) -> Handle;
    fn SetEvent(h_event: Handle) -> Bool;
    fn ResetEvent(h_event: Handle) -> Bool;
    fn WaitForMultipleObjects(
        n_count: u32,
        lp_handles: *const Handle,
        b_wait_all: Bool,
        dw_milliseconds: u32,
    ) -> u32;
    fn GetOverlappedResult(
        h_file: Handle,
        lp_overlapped: *mut Overlapped,
        lp_number_of_bytes_transferred: *mut u32,
        b_wait: Bool,
    ) -> Bool;
    fn CancelIoEx(h_file: Handle, lp_overlapped: *mut Overlapped) -> Bool;
    fn CloseHandle(h_object: Handle) -> Bool;
    fn GetLastError() -> u32;
    fn OpenProcess(dw_desired_access: u32, b_inherit_handle: Bool, dw_process_id: u32) -> Handle;
    fn GetExitCodeProcess(h_process: Handle, lp_exit_code: *mut u32) -> Bool;
}

#[link(name = "bcrypt")]
extern "system" {
    fn BCryptGenRandom(
        h_algorithm: *mut c_void,
        pb_buffer: *mut u8,
        cb_buffer: u32,
        dw_flags: u32,
    ) -> i32;
}

struct StopSignal {
    event: Handle,
    stopped: AtomicBool,
}

// SAFETY: `event` is a Windows manual-reset event kernel handle safe to signal from any thread.
unsafe impl Send for StopSignal {}
unsafe impl Sync for StopSignal {}

impl Drop for StopSignal {
    fn drop(&mut self) {
        if !self.event.is_null() {
            unsafe {
                CloseHandle(self.event);
            }
        }
    }
}

#[derive(Clone)]
pub struct ListenerStop {
    sig: Arc<StopSignal>,
}

impl ListenerStop {
    pub fn stop(&self) {
        self.sig.stopped.store(true, Ordering::SeqCst);
        unsafe {
            SetEvent(self.sig.event);
        }
    }
}

pub struct PlatformListener {
    wide_name: Vec<u16>,
    pending_first: Option<Handle>,
    connect_event: Handle,
    stop: Arc<StopSignal>,
}

// SAFETY: Owned exclusively by the accept loop thread; `stop` uses a thread-safe `Arc`.
unsafe impl Send for PlatformListener {}

impl PlatformListener {
    pub fn bind(address: &str) -> io::Result<Self> {
        let wide_name: Vec<u16> = OsStr::new(address)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();

        let first = create_pipe_instance(&wide_name, true)?;

        let connect_event = unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) };
        if connect_event.is_null() {
            let e = io::Error::last_os_error();
            unsafe {
                CloseHandle(first);
            }
            return Err(e);
        }

        let stop_event = unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) };
        if stop_event.is_null() {
            let e = io::Error::last_os_error();
            unsafe {
                CloseHandle(connect_event);
                CloseHandle(first);
            }
            return Err(e);
        }

        Ok(Self {
            wide_name,
            pending_first: Some(first),
            connect_event,
            stop: Arc::new(StopSignal {
                event: stop_event,
                stopped: AtomicBool::new(false),
            }),
        })
    }

    pub fn stop_handle(&self) -> ListenerStop {
        ListenerStop {
            sig: Arc::clone(&self.stop),
        }
    }

    /// Accepts one client connection, returning `Ok(None)` when stopped cleanly.
    pub fn accept(&mut self) -> io::Result<Option<DaemonStream>> {
        if self.stop.stopped.load(Ordering::SeqCst) {
            return Ok(None);
        }

        let pipe = match self.pending_first.take() {
            Some(h) => h,
            None => create_pipe_instance(&self.wide_name, false)?,
        };

        let mut ov = Box::new(Overlapped {
            internal: 0,
            internal_high: 0,
            offset: 0,
            offset_high: 0,
            h_event: self.connect_event,
        });

        unsafe {
            ResetEvent(self.connect_event);
            let ok = ConnectNamedPipe(pipe, &mut *ov);
            if ok == 0 {
                let err = GetLastError();
                if err == ERROR_PIPE_CONNECTED {
                    // Client connected between CreateNamedPipeW and ConnectNamedPipe.
                } else if err == ERROR_IO_PENDING {
                    let handles = [self.connect_event, self.stop.event];
                    let wait = WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE);
                    if wait == WAIT_OBJECT_0 + 1 {
                        CancelIoEx(pipe, &mut *ov);
                        let mut dummy: u32 = 0;
                        let _ = GetOverlappedResult(pipe, &mut *ov, &mut dummy, 1);
                        CloseHandle(pipe);
                        return Ok(None);
                    }
                    if wait != WAIT_OBJECT_0 {
                        let e = io::Error::last_os_error();
                        CancelIoEx(pipe, &mut *ov);
                        let mut dummy: u32 = 0;
                        let _ = GetOverlappedResult(pipe, &mut *ov, &mut dummy, 1);
                        CloseHandle(pipe);
                        return Err(e);
                    }
                    let mut dummy: u32 = 0;
                    if GetOverlappedResult(pipe, &mut *ov, &mut dummy, 0) == 0 {
                        let e = io::Error::last_os_error();
                        CloseHandle(pipe);
                        return Err(e);
                    }
                } else {
                    CloseHandle(pipe);
                    return Err(io::Error::from_raw_os_error(err as i32));
                }
            }
        }

        DaemonStream::from_windows_handle(pipe).map(Some)
    }
}

impl Drop for PlatformListener {
    fn drop(&mut self) {
        if let Some(h) = self.pending_first.take() {
            unsafe {
                CloseHandle(h);
            }
        }
        if !self.connect_event.is_null() {
            unsafe {
                CloseHandle(self.connect_event);
            }
        }
    }
}

fn create_pipe_instance(wide_name: &[u16], first: bool) -> io::Result<Handle> {
    let mut open_mode = PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED;
    if first {
        open_mode |= FILE_FLAG_FIRST_PIPE_INSTANCE;
    }
    let pipe_mode = PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS;
    let h = unsafe {
        CreateNamedPipeW(
            wide_name.as_ptr(),
            open_mode,
            pipe_mode,
            PIPE_UNLIMITED_INSTANCES,
            65536,
            65536,
            0,
            ptr::null(),
        )
    };
    if h == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    Ok(h)
}

pub fn is_process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return GetLastError() == ERROR_ACCESS_DENIED;
        }
        let mut code: u32 = 0;
        let ok = GetExitCodeProcess(h, &mut code);
        CloseHandle(h);
        ok != 0 && code == STILL_ACTIVE
    }
}

pub fn random_hex_token(num_bytes: usize) -> io::Result<String> {
    let mut buf = vec![0u8; num_bytes];
    let status = unsafe {
        BCryptGenRandom(
            ptr::null_mut(),
            buf.as_mut_ptr(),
            buf.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status < 0 {
        return Err(io::Error::other(format!("BCryptGenRandom failed: 0x{status:x}")));
    }
    Ok(hex_encode(&buf))
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn endpoint_kind() -> &'static str {
    "windows_pipe"
}
