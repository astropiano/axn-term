//! OS sleep inhibition keyed by PTY id (`set_stay_awake`). The inhibitor is
//! held while at least one holder exists; the PTY exit watcher releases
//! dead ids, so a session can never keep the machine awake after it is
//! gone. Each platform guard also self-terminates with the app process —
//! a hard crash never orphans it.

use std::collections::HashSet;
use std::io;

use tauri::State;

use crate::AppState;

/// Which PTY ids asked for a sleep inhibitor, plus the OS-level guard held
/// while the set is non-empty.
pub(crate) struct StayAwake {
    holders: HashSet<String>,
    inhibitor: Option<SleepInhibitor>,
}

impl StayAwake {
    pub(crate) fn new() -> Self {
        Self {
            holders: HashSet::new(),
            inhibitor: None,
        }
    }

    /// Record or drop a holder; returns whether sleep is now inhibited.
    pub(crate) fn set(&mut self, pty_id: &str, on: bool) -> bool {
        self.set_with(pty_id, on, SleepInhibitor::acquire)
    }

    fn set_with(
        &mut self,
        pty_id: &str,
        on: bool,
        acquire: impl FnOnce() -> io::Result<SleepInhibitor>,
    ) -> bool {
        if !on {
            self.holders.remove(pty_id);
            if self.holders.is_empty() {
                self.inhibitor = None;
            }
            return false;
        }
        self.holders.insert(pty_id.to_string());
        if self.inhibitor.is_none() {
            match acquire() {
                Ok(guard) => self.inhibitor = Some(guard),
                Err(e) => {
                    // The claim fails rather than lie about being held.
                    self.holders.remove(pty_id);
                    log::warn!("stay-awake: cannot inhibit sleep — {e}");
                    return false;
                }
            }
        }
        true
    }

    /// A PTY exited underneath a holder — drop its claim (idempotent).
    pub(crate) fn release(&mut self, pty_id: &str) {
        self.holders.remove(pty_id);
        if self.holders.is_empty() {
            self.inhibitor = None;
        }
    }

    /// Drop every claim — called from the single app-teardown path.
    pub(crate) fn clear(&mut self) {
        self.holders.clear();
        self.inhibitor = None;
    }
}

/// The platform guard itself: sleep stays inhibited until it is dropped.
struct SleepInhibitor {
    #[cfg(unix)]
    child: Option<std::process::Child>,
}

impl SleepInhibitor {
    /// `-w` ties the assertion to our pid — if the app dies, caffeinate
    /// exits with it and can never be orphaned into a permanent lock.
    #[cfg(target_os = "macos")]
    fn acquire() -> io::Result<Self> {
        let child = std::process::Command::new("caffeinate")
            .arg("-dims")
            .arg("-w")
            .arg(std::process::id().to_string())
            .spawn()?;
        Ok(Self {
            child: Some(child),
        })
    }

    /// systemd-inhibit holds the lock fd while the wrapped command runs;
    /// `tail --pid` exits when our pid does — same crash-safety as `-w`.
    #[cfg(target_os = "linux")]
    fn acquire() -> io::Result<Self> {
        let child = std::process::Command::new("systemd-inhibit")
            .arg("--what=sleep:idle")
            .arg("--why=axn-term session stay-alive")
            .arg("--mode=block")
            .arg("tail")
            .arg(format!("--pid={}", std::process::id()))
            .arg("-f")
            .arg("/dev/null")
            .spawn()?;
        Ok(Self {
            child: Some(child),
        })
    }

    /// Process-wide execution state — clears automatically on exit.
    #[cfg(windows)]
    fn acquire() -> io::Result<Self> {
        use windows_sys::Win32::System::Power::{
            SetThreadExecutionState, ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED,
        };
        unsafe {
            SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED);
        }
        Ok(Self {})
    }

    /// A guard that holds nothing — tests drive the bookkeeping without
    /// touching the platform.
    #[cfg(test)]
    fn noop() -> Self {
        Self {
            #[cfg(unix)]
            child: None,
        }
    }
}

impl Drop for SleepInhibitor {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        #[cfg(windows)]
        unsafe {
            use windows_sys::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS};
            SetThreadExecutionState(ES_CONTINUOUS);
        }
    }
}

#[tauri::command]
pub(crate) fn set_stay_awake(
    state: State<'_, AppState>,
    pty_id: String,
    on: bool,
) -> Result<bool, String> {
    let mut awake = state.stay_awake.lock().map_err(|e| e.to_string())?;
    Ok(awake.set(&pty_id, on))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn noop() -> io::Result<SleepInhibitor> {
        Ok(SleepInhibitor::noop())
    }

    fn failing() -> io::Result<SleepInhibitor> {
        Err(io::Error::new(io::ErrorKind::Other, "no inhibitor"))
    }

    #[test]
    fn multiple_holders_share_one_inhibitor() {
        let mut awake = StayAwake::new();
        assert!(awake.set_with("a", true, noop));
        assert!(awake.set_with("b", true, noop));
        assert!(awake.inhibitor.is_some());
        // Releasing one of two keeps the guard.
        assert!(!awake.set_with("a", false, noop));
        assert!(awake.inhibitor.is_some());
        // …the last one drops it.
        assert!(!awake.set_with("b", false, noop));
        assert!(awake.inhibitor.is_none());
    }

    #[test]
    fn failed_acquire_drops_the_claim() {
        let mut awake = StayAwake::new();
        assert!(!awake.set_with("a", true, failing));
        assert!(awake.holders.is_empty());
        assert!(awake.inhibitor.is_none());
        // A later successful acquire still works.
        assert!(awake.set_with("a", true, noop));
        assert!(awake.inhibitor.is_some());
    }

    #[test]
    fn release_after_pty_exit_clears_last_holder() {
        let mut awake = StayAwake::new();
        assert!(awake.set_with("a", true, noop));
        awake.release("a");
        assert!(awake.inhibitor.is_none());
        // Releasing a non-holder is a no-op.
        awake.release("never-held");
    }
}
