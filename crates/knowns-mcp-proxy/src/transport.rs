use std::io::{self, Read, Write};
use std::time::Duration;

#[cfg(windows)]
use crate::transport_windows as imp;
#[cfg(unix)]
use crate::transport_unix as imp;

#[derive(Debug)]
pub enum DialError {
    UnsupportedKind(String),
    #[cfg_attr(not(windows), allow(dead_code))]
    BadServerPid { expected: u32, actual: u32 },
    Io(io::Error),
}

impl std::fmt::Display for DialError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnsupportedKind(k) => write!(f, "unsupported endpoint kind: {k}"),
            Self::BadServerPid { expected, actual } => {
                write!(f, "pipe server pid mismatch (expected {expected}, got {actual})")
            }
            Self::Io(e) => write!(f, "{e}"),
        }
    }
}

/// Full-duplex bidirectional byte stream to/from a Knowns MCP endpoint
/// (Overlapped Named Pipe on Windows, Unix Domain Socket on macOS/Linux).
pub struct DaemonStream {
    inner: imp::InnerStream,
}

impl DaemonStream {
    pub fn dial(kind: &str, address: &str, expected_pid: u32) -> Result<Self, DialError> {
        let inner = imp::InnerStream::dial(kind, address, expected_pid)?;
        Ok(Self { inner })
    }

    #[cfg(windows)]
    pub fn from_windows_handle(handle: *mut std::ffi::c_void) -> io::Result<Self> {
        Ok(Self {
            inner: imp::InnerStream::from_raw_handle(handle)?,
        })
    }

    #[cfg(unix)]
    pub fn from_unix_stream(stream: std::os::unix::net::UnixStream) -> Self {
        Self {
            inner: imp::InnerStream::from_unix_stream(stream),
        }
    }

    pub fn try_clone(&self) -> io::Result<Self> {
        Ok(Self {
            inner: self.inner.try_clone()?,
        })
    }

    pub fn set_read_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        self.inner.set_read_timeout(timeout)
    }

    pub fn close(&self) {
        self.inner.close();
    }
}

impl Read for DaemonStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.inner.read(buf)
    }
}

impl Write for DaemonStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.inner.write(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
