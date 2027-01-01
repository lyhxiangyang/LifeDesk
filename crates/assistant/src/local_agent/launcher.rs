//! macOS GUI launches need not have a shell PATH. Never execute a wrapper,
//! environment override, service field, or a workspace-supplied executable.
use super::{process, Error, Result, UNSUPPORTED};
use std::{
    fs,
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Command,
};
use tempfile::TempDir;

const CANDIDATES: &[&str] = &[
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
    "/Applications/Codex.app/Contents/Resources/codex",
];

const REQUIREMENT: &str = r#"-R=anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2" and identifier "codex""#;

// app-server has no exec --ignore-user-config. Hide the real home from the
// CLI except for its own login and installation ID. Only Codex opens these.
// 0.179.0 opens its existing installation_id read/write, even when valid.
// It cannot create it, change its permissions, or update the login. Keep
// managed requirements in force, never grant trust, and forbid subprocesses.
const PROFILE: &str = r#"
(version 1)
(allow default)
(deny process-fork)
(deny process-exec*)
(allow process-exec* (literal (param "BIN")))
(deny network-bind)
(deny network-inbound)
(deny file-write*)
(allow file-write* (subpath (param "TMP")) (literal "/dev/null"))
(deny file-read* (with errno 2)
    (subpath (param "HOME"))
    (literal "/private/etc/codex/config.toml")
    (subpath "/private/tmp/.codex") (subpath "/private/.codex") (subpath "/.codex"))
(allow file-read-metadata (literal (param "CODEX")) (literal (param "HOME")))
(allow file-read* (literal (string-append (param "CODEX") "/auth.json"))
                  (literal (string-append (param "CODEX") "/installation_id")))
(allow file-write-data (literal (string-append (param "CODEX") "/installation_id")))
"#;

const CONFIG: &[&str] = &[
    "model_provider=\"openai\"",
    "chatgpt_base_url=\"https://chatgpt.com/backend-api\"",
    // In 0.179.0 a nonempty openai_base_url overrides ChatGPT inference too.
    // Clear overrides so the signed CLI picks its ChatGPT backend for this login.
    "openai_base_url=\"\"",
    "approval_policy=\"never\"",
    "sandbox_mode=\"read-only\"",
    "web_search=\"disabled\"",
    "history.persistence=\"none\"",
    "mcp_servers={}",
    "plugins={}",
    "mcp_oauth_credentials_store=\"disabled\"",
    "project_doc_max_bytes=0",
    "analytics.enabled=false",
    "check_for_update_on_startup=false",
    "features.shell_tool=false",
    "features.unified_exec=false",
    "features.shell_snapshot=false",
    "features.apps=false",
    "features.plugins=false",
    "features.remote_plugin=false",
    "features.hooks=false",
    "features.multi_agent=false",
    "features.multi_agent_v2=false",
    "features.memories=false",
    "features.image_generation=false",
    "features.browser_use=false",
    "features.computer_use=false",
    "features.daemon_auto_start=false",
    "features.daemon_updates=false",
    "features.mcp_connection_sharing=false",
    "features.unbounded_connection_retries=false",
];

pub(super) fn installed() -> Option<&'static Path> {
    CANDIDATES.iter().map(Path::new).find(|path| path.is_file())
}

pub(super) fn trusted(path: &Path) -> Result<PathBuf> {
    if !CANDIDATES.iter().any(|&known| path == Path::new(known)) {
        return Err(UNSUPPORTED);
    }
    let binary = path.canonicalize().map_err(|_| UNSUPPORTED)?;
    if binary != path
        && !matches!(
            binary.to_str(),
            Some(
                "/opt/homebrew/Caskroom/codex/0.179.0/bin/codex"
                    | "/usr/local/Caskroom/codex/0.179.0/bin/codex"
            )
        )
    {
        return Err(UNSUPPORTED);
    }
    Ok(binary)
}

pub(super) struct Workspace {
    dir: TempDir,
    pub(super) cwd: PathBuf,
}

impl Workspace {
    pub(super) fn new() -> Result<Self> {
        let dir = tempfile::Builder::new()
            .prefix("lifedesk-")
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir_in("/private/tmp")
            .map_err(|_| Error::INTERNAL)?;
        for name in ["cwd", "home", "state"] {
            fs::create_dir(dir.path().join(name)).map_err(|_| Error::INTERNAL)?;
        }
        Ok(Self {
            cwd: dir.path().join("cwd"),
            dir,
        })
    }

    pub(super) fn command(&self, bin: &Path) -> Command {
        let root = self.dir.path();
        let mut cmd = Command::new(bin);
        cmd.current_dir(&self.cwd)
            .env_clear()
            .env("HOME", root.join("home"))
            .env("CODEX_SQLITE_HOME", root.join("state"))
            .env("TMPDIR", root)
            .env("PATH", "/usr/bin:/bin")
            .env("LANG", "en_US.UTF-8");
        cmd
    }

    fn sandbox(&self, binary: &Path, home: &Path) -> Result<Command> {
        let codex_home = home.join(".codex");
        let mut cmd = self.command(Path::new("/usr/bin/sandbox-exec"));
        for (key, value) in [
            ("BIN", binary),
            ("HOME", home),
            ("CODEX", &codex_home),
            ("TMP", self.dir.path()),
        ] {
            let path = value.to_str().ok_or(UNSUPPORTED)?;
            cmd.arg("-D").arg(format!("{key}={path}"));
        }
        cmd.args(["-p", PROFILE])
            .arg(binary)
            .env("CODEX_HOME", codex_home);
        Ok(cmd)
    }

    fn server(&self, binary: &Path, home: &Path) -> Result<Command> {
        let mut cmd = self.sandbox(binary, home)?;
        cmd.args(["app-server", "--stdio", "--strict-config", "--log-dir"])
            .arg(self.dir.path().join("state"));
        for setting in CONFIG {
            cmd.args(["-c", setting]);
        }
        Ok(cmd)
    }

    pub(super) async fn launch(&self) -> Result<process::Process> {
        self.launch_for(&std::env::home_dir().ok_or(UNSUPPORTED)?)
            .await
    }

    pub(super) async fn launch_for(&self, home: &Path) -> Result<process::Process> {
        let binary = trusted(installed().ok_or(Error::UNCONFIGURED)?)?;
        let stamp = || {
            let meta = binary.symlink_metadata().map_err(|_| UNSUPPORTED)?;
            if !meta.is_file() || meta.mode() & 0o022 != 0 || meta.mode() & 0o111 == 0 {
                return Err(UNSUPPORTED);
            }
            Ok((meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec()))
        };
        let before = stamp()?;
        let mut verify = self.command(Path::new("/usr/bin/codesign"));
        verify
            .args(["--verify", "--strict", REQUIREMENT])
            .arg(&binary);
        process::verify(&mut verify)
            .await
            .map_err(|_| UNSUPPORTED)?;
        if before != stamp()? {
            return Err(UNSUPPORTED);
        }
        let codex_home = home.join(".codex");
        if !codex_home.is_dir() {
            return Err(Error::UNCONFIGURED);
        }
        if codex_home.canonicalize().map_err(|_| UNSUPPORTED)? != codex_home {
            return Err(UNSUPPORTED);
        }
        let process = process::Process::start(&mut self.server(&binary, home)?)?;
        if before != stamp()? {
            return Err(UNSUPPORTED);
        }
        Ok(process)
    }
}
