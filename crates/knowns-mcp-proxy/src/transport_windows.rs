#![cfg(windows)]

use std::ffi::c_void;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use crate::transport::DialError;

type Handle = *mut c_void;
type Bool = i32;

const INVALID_HANDLE_VALUE: Handle = -1isize as Handle;

const GENERIC_READ: u32 = 0x8000_0000;
const GENERIC_WRITE: u32 = 0x4000_0000;
const OPEN_EXISTING: u32 = 3;
const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
// SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION: server can identify caller, never impersonate.
const SECURITY_IDENTIFY: u32 = 0x0010_0000 | 0x0001_0000;

const ERROR_INVALID_HANDLE: u32 = 6;
const ERROR_BROKEN_PIPE: u32 = 109;
const ERROR_PIPE_BUSY: u32 = 231;
const ERROR_PIPE_NOT_CONNECTED: u32 = 233;
const ERROR_OPERATION_ABORTED: u32 = 995;
const ERROR_IO_PENDING: u32 = 997;

const WAIT_OBJECT_0: u32 = 0x0000_0000;
const WAIT_TIMEOUT: u32 = 0x0000_0102;
const INFINITE: u32 = 0xFFFF_FFFF;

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
    fn CreateFileW(
        lp_file_name: *const u16,
        dw_desired_access: u32,
        dw_share_mode: u32,
        lp_security_attributes: *const c_void,
        dw_creation_disposition: u32,
        dw_flags_and_attributes: u32,
        h_template_file: Handle,
    ) -> Handle;

    fn ReadFile(
        h_file: Handle,
        lp_buffer: *mut c_void,
        n_number_of_bytes_to_read: u32,
        lp_number_of_bytes_read: *mut u32,
        lp_overlapped: *mut Overlapped,
    ) -> Bool;

    fn WriteFile(
        h_file: Handle,
        lp_buffer: *const c_void,
        n_number_of_bytes_to_write: u32,
        lp_number_of_bytes_written: *mut u32,
        lp_overlapped: *mut Overlapped,
    ) -> Bool;

    fn CreateEventW(
        lp_event_attributes: *const c_void,
        b_manual_reset: Bool,
        b_initial_state: Bool,
        lp_name: *const u16,
    ) -> Handle;

    fn ResetEvent(h_event: Handle) -> Bool;

    fn WaitForSingleObject(h_handle: Handle, dw_milliseconds: u32) -> u32;

    fn GetOverlappedResult(
        h_file: Handle,
        lp_overlapped: *mut Overlapped,
        lp_number_of_bytes_transferred: *mut u32,
        b_wait: Bool,
    ) -> Bool;

    fn CancelIoEx(h_file: Handle, lp_overlapped: *mut Overlapped) -> Bool;

    fn WaitNamedPipeW(lp_named_pipe_name: *const u16, n_time_out: u32) -> Bool;

    fn GetNamedPipeServerProcessId(pipe: Handle, server_process_id: *mut u32) -> Bool;

    fn CloseHandle(h_object: Handle) -> Bool;

    fn GetLastError() -> u32;
}

struct PipeState {
    handle: Handle,
    read_event: Handle,
    write_event: Handle,
    read_lock: Mutex<()>,
    write_lock: Mutex<()>,
    read_timeout: Mutex<Option<Duration>>,
    closed: AtomicBool,
    io_gate: (Mutex<IoGate>, Condvar),
}

struct IoGate {
    closing: bool,
    active: usize,
}

// SAFETY: Access to `handle`, `read_event`, and `write_event` is synchronized via `read_lock`,
// `write_lock`, and `io_gate`; handles are closed only in `Drop` or after `active == 0`.
unsafe impl Send for PipeState {}
unsafe impl Sync for PipeState {}

impl PipeState {
    fn enter_io(&self) -> bool {
        let (lock, _) = &self.io_gate;
        let mut gate = lock.lock().unwrap_or_else(|e| e.into_inner());
        if gate.closing {
            return false;
        }
        gate.active += 1;
        true
    }

    fn leave_io(&self) {
        let (lock, cvar) = &self.io_gate;
        let mut gate = lock.lock().unwrap_or_else(|e| e.into_inner());
        gate.active = gate.active.saturating_sub(1);
        if gate.closing && gate.active == 0 {
            cvar.notify_all();
        }
    }

    fn close_now(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        let (lock, cvar) = &self.io_gate;
        {
            let mut gate = lock.lock().unwrap_or_else(|e| e.into_inner());
            gate.closing = true;
            while gate.active > 0 {
                unsafe {
                    CancelIoEx(self.handle, ptr::null_mut());
                }
                let (next, _) = cvar
                    .wait_timeout(gate, Duration::from_millis(10))
                    .unwrap_or_else(|e| e.into_inner());
                gate = next;
            }
        }
        unsafe {
            CloseHandle(self.handle);
            CloseHandle(self.read_event);
            CloseHandle(self.write_event);
        }
    }
}

impl Drop for PipeState {
    fn drop(&mut self) {
        self.close_now();
    }
}

#[derive(Clone)]
pub struct InnerStream {
    state: Arc<PipeState>,
}

impl InnerStream {
    pub fn dial(kind: &str, address: &str, expected_pid: u32) -> Result<Self, DialError> {
        if kind != "windows_pipe" {
            return Err(DialError::UnsupportedKind(kind.to_string()));
        }

        let wide: Vec<u16> = std::ffi::OsStr::new(address)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();

        let mut handle = INVALID_HANDLE_VALUE;
        let mut last_err: u32 = 0;

        for _ in 0..20 {
            let h = unsafe {
                CreateFileW(
                    wide.as_ptr(),
                    GENERIC_READ | GENERIC_WRITE,
                    0,
                    ptr::null(),
                    OPEN_EXISTING,
                    FILE_FLAG_OVERLAPPED | SECURITY_IDENTIFY,
                    ptr::null_mut(),
                )
            };
            if h != INVALID_HANDLE_VALUE {
                handle = h;
                break;
            }
            last_err = unsafe { GetLastError() };
            if last_err == ERROR_PIPE_BUSY {
                unsafe {
                    WaitNamedPipeW(wide.as_ptr(), 200);
                }
                continue;
            }
            return Err(DialError::Io(io::Error::from_raw_os_error(last_err as i32)));
        }

        if handle == INVALID_HANDLE_VALUE {
            let err = if last_err != 0 {
                io::Error::from_raw_os_error(last_err as i32)
            } else {
                io::Error::new(io::ErrorKind::WouldBlock, "named pipe busy")
            };
            return Err(DialError::Io(err));
        }

        if expected_pid > 0 {
            let mut server_pid: u32 = 0;
            let ok = unsafe { GetNamedPipeServerProcessId(handle, &mut server_pid) };
            if ok == 0 || server_pid != expected_pid {
                unsafe {
                    CloseHandle(handle);
                }
                return Err(DialError::BadServerPid {
                    expected: expected_pid,
                    actual: server_pid,
                });
            }
        }

        Self::from_raw_handle(handle).map_err(DialError::Io)
    }

    /// Wraps an already-connected overlapped Named Pipe `HANDLE` (client or server side).
    pub fn from_raw_handle(handle: Handle) -> io::Result<Self> {
        let read_event = unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) };
        if read_event.is_null() {
            let e = io::Error::last_os_error();
            unsafe {
                CloseHandle(handle);
            }
            return Err(e);
        }

        let write_event = unsafe { CreateEventW(ptr::null(), 1, 0, ptr::null()) };
        if write_event.is_null() {
            let e = io::Error::last_os_error();
            unsafe {
                CloseHandle(read_event);
                CloseHandle(handle);
            }
            return Err(e);
        }

        Ok(Self {
            state: Arc::new(PipeState {
                handle,
                read_event,
                write_event,
                read_lock: Mutex::new(()),
                write_lock: Mutex::new(()),
                read_timeout: Mutex::new(None),
                closed: AtomicBool::new(false),
                io_gate: (
                    Mutex::new(IoGate {
                        closing: false,
                        active: 0,
                    }),
                    Condvar::new(),
                ),
            }),
        })
    }

    pub fn try_clone(&self) -> io::Result<Self> {
        Ok(self.clone())
    }

    pub fn set_read_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        let mut guard = self
            .state
            .read_timeout
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = timeout;
        Ok(())
    }

    pub fn close(&self) {
        self.state.close_now();
    }

    pub fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let _guard = self.state.read_lock.lock().unwrap_or_else(|e| e.into_inner());
        let timeout = *self
            .state
            .read_timeout
            .lock()
            .unwrap_or_else(|e| e.into_inner());

        loop {
            if !self.state.enter_io() {
                return Ok(0);
            }

            let res = self.read_once(buf, timeout);
            self.state.leave_io();

            match res {
                Ok(0) => continue,
                Ok(n) => return Ok(n),
                Err(code) if is_pipe_eof(code) => return Ok(0),
                Err(WAIT_TIMEOUT) => {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "timed out reading from named pipe",
                    ));
                }
                Err(code) => return Err(io::Error::from_raw_os_error(code as i32)),
            }
        }
    }

    fn read_once(&self, buf: &mut [u8], timeout: Option<Duration>) -> Result<usize, u32> {
        let max_len = buf.len().min(u32::MAX as usize) as u32;
        let mut ov = Box::new(Overlapped {
            internal: 0,
            internal_high: 0,
            offset: 0,
            offset_high: 0,
            h_event: self.state.read_event,
        });
        let mut transferred: u32 = 0;

        unsafe {
            ResetEvent(self.state.read_event);
            let ok = ReadFile(
                self.state.handle,
                buf.as_mut_ptr() as *mut c_void,
                max_len,
                &mut transferred,
                &mut *ov,
            );
            if ok != 0 {
                return Ok(transferred as usize);
            }
            let err = GetLastError();
            if err != ERROR_IO_PENDING {
                return Err(err);
            }

            let wait_ms = match timeout {
                Some(d) => d.as_millis().min((INFINITE - 1) as u128) as u32,
                None => INFINITE,
            };
            let wait_res = WaitForSingleObject(self.state.read_event, wait_ms);
            if wait_res == WAIT_TIMEOUT {
                CancelIoEx(self.state.handle, &mut *ov);
                // Always wait for cancellation to complete before freeing `ov` and `buf`.
                let _ = GetOverlappedResult(self.state.handle, &mut *ov, &mut transferred, 1);
                return Err(WAIT_TIMEOUT);
            }
            if wait_res != WAIT_OBJECT_0 {
                let last = GetLastError();
                CancelIoEx(self.state.handle, &mut *ov);
                let _ = GetOverlappedResult(self.state.handle, &mut *ov, &mut transferred, 1);
                return Err(last);
            }

            let done = GetOverlappedResult(self.state.handle, &mut *ov, &mut transferred, 0);
            if done == 0 {
                return Err(GetLastError());
            }
            Ok(transferred as usize)
        }
    }

    pub fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let _guard = self
            .state
            .write_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());

        if !self.state.enter_io() {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "named pipe closed",
            ));
        }

        let res = self.write_once(buf);
        self.state.leave_io();

        match res {
            Ok(n) => Ok(n),
            Err(code) => Err(io::Error::from_raw_os_error(code as i32)),
        }
    }

    fn write_once(&self, buf: &[u8]) -> Result<usize, u32> {
        let max_len = buf.len().min(u32::MAX as usize) as u32;
        let mut ov = Box::new(Overlapped {
            internal: 0,
            internal_high: 0,
            offset: 0,
            offset_high: 0,
            h_event: self.state.write_event,
        });
        let mut transferred: u32 = 0;

        unsafe {
            ResetEvent(self.state.write_event);
            let ok = WriteFile(
                self.state.handle,
                buf.as_ptr() as *const c_void,
                max_len,
                &mut transferred,
                &mut *ov,
            );
            if ok != 0 {
                return Ok(transferred as usize);
            }
            let err = GetLastError();
            if err != ERROR_IO_PENDING {
                return Err(err);
            }
            let done = GetOverlappedResult(self.state.handle, &mut *ov, &mut transferred, 1);
            if done == 0 {
                return Err(GetLastError());
            }
            Ok(transferred as usize)
        }
    }
}

fn is_pipe_eof(code: u32) -> bool {
    matches!(
        code,
        ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED | ERROR_OPERATION_ABORTED | ERROR_INVALID_HANDLE
    )
}
