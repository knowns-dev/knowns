#![cfg(unix)]

use std::fs::{self, File, Permissions};
use std::io::{self, Read};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use crate::transport::DaemonStream;

#[derive(Clone)]
pub struct ListenerStop {
    stopped: Arc<AtomicBool>,
}

impl ListenerStop {
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
    }
}

pub struct PlatformListener {
    listener: UnixListener,
    path: PathBuf,
    stopped: Arc<AtomicBool>,
}

impl PlatformListener {
    pub fn bind(address: &str) -> io::Result<Self> {
        let path = PathBuf::from(address);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
            let _ = fs::set_permissions(parent, Permissions::from_mode(0o700));
        }
        if path.exists() {
            let _ = fs::remove_file(&path);
        }
        let listener = UnixListener::bind(&path)?;
        fs::set_permissions(&path, Permissions::from_mode(0o600))?;
        listener.set_nonblocking(true)?;
        Ok(Self {
            listener,
            path,
            stopped: Arc::new(AtomicBool::new(false)),
        })
    }

    pub fn stop_handle(&self) -> ListenerStop {
        ListenerStop {
            stopped: Arc::clone(&self.stopped),
        }
    }

    pub fn accept(&mut self) -> io::Result<Option<DaemonStream>> {
        loop {
            if self.stopped.load(Ordering::SeqCst) {
                return Ok(None);
            }
            match self.listener.accept() {
                Ok((stream, _)) => {
                    stream.set_nonblocking(false)?;
                    return Ok(Some(DaemonStream::from_unix_stream(stream)));
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(25));
                }
                Err(e) => return Err(e),
            }
        }
    }
}

impl Drop for PlatformListener {
    fn drop(&mut self) {
        if Path::new(&self.path).exists() {
            let _ = fs::remove_file(&self.path);
        }
    }
}

extern "C" {
    fn kill(pid: i32, sig: i32) -> i32;
}

pub fn is_process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    let rc = unsafe { kill(pid as i32, 0) };
    if rc == 0 {
        return true;
    }
    matches!(io::Error::last_os_error().raw_os_error(), Some(1)) // EPERM => alive
}

pub fn random_hex_token(num_bytes: usize) -> io::Result<String> {
    let mut f = File::open("/dev/urandom")?;
    let mut buf = vec![0u8; num_bytes];
    f.read_exact(&mut buf)?;
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(buf.len() * 2);
    for &b in &buf {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    Ok(out)
}

pub fn endpoint_kind() -> &'static str {
    "unix_socket"
}
