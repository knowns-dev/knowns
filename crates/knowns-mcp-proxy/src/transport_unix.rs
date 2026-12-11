#![cfg(unix)]

use std::io::{self, Read, Write};
use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::time::Duration;

use crate::transport::DialError;

pub struct InnerStream {
    stream: UnixStream,
}

impl InnerStream {
    pub fn dial(kind: &str, address: &str, _expected_pid: u32) -> Result<Self, DialError> {
        if kind != "unix_socket" {
            return Err(DialError::UnsupportedKind(kind.to_string()));
        }
        let stream = UnixStream::connect(address).map_err(DialError::Io)?;
        Ok(Self { stream })
    }

    pub fn from_unix_stream(stream: UnixStream) -> Self {
        Self { stream }
    }

    pub fn try_clone(&self) -> io::Result<Self> {
        Ok(Self {
            stream: self.stream.try_clone()?,
        })
    }

    pub fn set_read_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        self.stream.set_read_timeout(timeout)
    }

    pub fn close(&self) {
        let _ = self.stream.shutdown(Shutdown::Both);
    }

    pub fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.stream.read(buf)
    }

    pub fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.stream.write(buf)
    }
}
