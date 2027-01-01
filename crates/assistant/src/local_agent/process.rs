//! One child per operation. The future owns the process group and the pipes.
//! Dropping the future (including during a blocked write) kills and reaps it.
use super::{Error, Result};
use std::{
    os::unix::process::CommandExt,
    process::{Child, Command, Stdio},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, Take},
    net::unix::pipe::{Receiver, Sender},
};

const MAX_OUTPUT: u64 = 2 * 1024 * 1024;

pub(super) struct Group {
    child: Child,
    reaped: bool,
}

impl Group {
    fn start(command: &mut Command) -> Result<Self> {
        let child = command
            .process_group(0)
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| Error::UNCONFIGURED)?;
        Ok(Self {
            child,
            reaped: false,
        })
    }

    async fn wait(mut self) -> Result<()> {
        loop {
            if let Some(status) = self.child.try_wait().map_err(|_| Error::INTERNAL)? {
                self.reaped = true;
                return if status.success() {
                    Ok(())
                } else {
                    Err(Error::SERVICE_ERROR)
                };
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

impl Drop for Group {
    fn drop(&mut self) {
        if !self.reaped {
            // SAFETY: process_group(0) made this unreaped child's PID its own
            // PGID. Never signal it after wait, when its PID could be reused.
            unsafe { libc::killpg(self.child.id() as libc::pid_t, libc::SIGKILL) };
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

pub(super) async fn verify(command: &mut Command) -> Result<()> {
    command.stdin(Stdio::null()).stdout(Stdio::null());
    Group::start(command)?.wait().await
}

pub(super) struct Process {
    group: Group,
    stdin: Sender,
    stdout: Take<BufReader<Receiver>>,
}

impl Process {
    pub(super) fn start(command: &mut Command) -> Result<Self> {
        command.stdin(Stdio::piped()).stdout(Stdio::piped());
        let mut group = Group::start(command)?;
        let input = group.child.stdin.take().ok_or(Error::INTERNAL)?;
        let output = group.child.stdout.take().ok_or(Error::INTERNAL)?;
        let stdin = Sender::from_owned_fd(input.into()).map_err(|_| Error::INTERNAL)?;
        let stdout = Receiver::from_owned_fd(output.into()).map_err(|_| Error::INTERNAL)?;
        Ok(Self {
            group,
            stdin,
            stdout: BufReader::new(stdout).take(MAX_OUTPUT + 1),
        })
    }

    pub(super) async fn send(&mut self, data: &[u8]) -> Result<()> {
        self.stdin
            .write_all(data)
            .await
            .map_err(|_| Error::SERVICE_ERROR)
    }

    async fn read_line(&mut self) -> Result<Option<Vec<u8>>> {
        let mut bytes = Vec::new();
        if self
            .stdout
            .read_until(b'\n', &mut bytes)
            .await
            .map_err(|_| Error::INCOMPLETE)?
            == 0
        {
            return Ok(None);
        }
        if self.stdout.limit() == 0 || !bytes.ends_with(b"\n") {
            return Err(Error::INCOMPLETE);
        }
        Ok(Some(bytes))
    }

    pub(super) async fn line(&mut self) -> Result<Vec<u8>> {
        self.read_line().await?.ok_or(Error::INCOMPLETE)
    }

    // stdin EOF asks the stdio server to shut down. Don't publish a result
    // from a process that then errors, exceeds its budget or refuses to exit.
    pub(super) async fn finish(mut self, trailing: fn(&[u8]) -> Result<()>) -> Result<()> {
        self.stdin
            .shutdown()
            .await
            .map_err(|_| Error::SERVICE_ERROR)?;
        while let Some(line) = self.read_line().await? {
            trailing(&line)?;
        }
        self.group.wait().await
    }
}
