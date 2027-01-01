//! Reclaimable disk-space candidates: Trash, Docker's own df, container-VM
//! images, dev caches — the spots a disk-space analyzer flags, restricted
//! to things the user can regenerate or safely delete. Read-only: the
//! plugin reports sizes and reclaim hints, it never deletes.

use serde::Serialize;
use std::path::Path;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DiskSpaceCandidate {
    /// Stable id: 'trash', 'docker:Images', 'colima:default', … — the
    /// prefix before ':' selects the plugin's localized label.
    id: String,
    /// Path or tool this size belongs to.
    detail: Option<String>,
    bytes: u64,
    /// Short reclaim hint, mostly a command — kept out of the i18n
    /// catalogs on purpose.
    reclaim: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DiskSpaceReport {
    /// Volume holding the home dir — context for the candidates.
    total_bytes: u64,
    avail_bytes: u64,
    candidates: Vec<DiskSpaceCandidate>,
}

// Slow path — walks several directories and spawns `docker`; off the main
// thread like get_memory_stats.
#[tauri::command]
pub(crate) async fn get_disk_space() -> Result<DiskSpaceReport, String> {
    tauri::async_runtime::spawn_blocking(disk_space_blocking)
        .await
        .map_err(|e| e.to_string())?
}

fn disk_space_blocking() -> Result<DiskSpaceReport, String> {
    let home = dirs::home_dir();
    let mut candidates = Vec::new();
    if let Some(home) = &home {
        scan_dirs(home, &mut candidates);
        scan_vm_images(home, &mut candidates);
    }
    scan_docker(&mut candidates);
    let (total_bytes, avail_bytes) = home
        .as_deref()
        .map(volume_space)
        .unwrap_or((0, 0));
    Ok(DiskSpaceReport { total_bytes, avail_bytes, candidates })
}

fn push(candidates: &mut Vec<DiskSpaceCandidate>, id: &str, detail: &str, bytes: u64, reclaim: &str) {
    if bytes > 0 {
        candidates.push(DiskSpaceCandidate {
            id: id.to_string(),
            detail: Some(detail.to_string()),
            bytes,
            reclaim: Some(reclaim.to_string()),
        });
    }
}

/// Well-known home-relative directories that can be regenerated — skipped
/// silently when absent.
fn scan_dirs(home: &Path, candidates: &mut Vec<DiskSpaceCandidate>) {
    let mut dirs: Vec<(&str, &str, &str)> = vec![
        ("npm-cache", ".npm/_cacache", "npm cache clean --force"),
        ("pnpm-store", ".local/share/pnpm/store", "pnpm store prune"),
        ("cargo-registry", ".cargo/registry", "rm -rf ~/.cargo/registry"),
        ("gradle-cache", ".gradle/caches", "rm -rf ~/.gradle/caches"),
    ];
    if cfg!(target_os = "macos") {
        dirs.push(("trash", ".Trash", "Finder → Empty Trash"));
        dirs.push(("pnpm-store", "Library/pnpm/store", "pnpm store prune"));
        dirs.push(("brew-cache", "Library/Caches/Homebrew", "brew cleanup -s"));
        dirs.push((
            "xcode-derived-data",
            "Library/Developer/Xcode/DerivedData",
            "Xcode → Settings → Locations → DerivedData",
        ));
        dirs.push((
            "xcode-simulator-caches",
            "Library/Developer/CoreSimulator/Caches",
            "rm -rf ~/Library/Developer/CoreSimulator/Caches",
        ));
    } else if cfg!(target_os = "linux") {
        dirs.push(("trash", ".local/share/Trash/files", "rm -rf ~/.local/share/Trash/files/*"));
    }
    for (id, rel, reclaim) in dirs {
        let path = home.join(rel);
        if path.is_dir() {
            push(candidates, id, rel, dir_size(&path), reclaim);
        }
    }
}

/// Sparse VM disk images — the file's allocated blocks, not its length.
fn scan_vm_images(home: &Path, candidates: &mut Vec<DiskSpaceCandidate>) {
    for (root, prefix, reclaim) in [
        (home.join(".colima/_lima"), "colima", "colima delete"),
        (home.join(".lima"), "lima", "limactl delete"),
    ] {
        let Ok(entries) = std::fs::read_dir(&root) else { continue };
        for entry in entries.flatten() {
            let disk = entry.path().join("diffdisk");
            if disk.is_file() {
                push(
                    candidates,
                    &format!("{prefix}:{}", entry.file_name().to_string_lossy()),
                    &disk.display().to_string(),
                    file_bytes(&disk),
                    &format!("{reclaim} {}", entry.file_name().to_string_lossy()),
                );
            }
        }
    }
    // Podman machines keep one image dir per provider (applehv, qemu, …).
    let podman = home.join(".local/share/containers/podman/machine");
    if podman.is_dir() {
        push(
            candidates,
            "podman-machines",
            &podman.display().to_string(),
            dir_size(&podman),
            "podman machine rm <name>",
        );
    }
}

/// `docker system df` — per type (Images/Containers/Local Volumes/Build
/// Cache) Docker reports size and reclaimable; we surface the reclaimable
/// part only. No docker on PATH → no candidates.
fn scan_docker(candidates: &mut Vec<DiskSpaceCandidate>) {
    let Some(df) = run_command("docker", &["system", "df", "--format", "{{json .}}"]) else { return };
    for line in df.lines() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };
        let Some(kind) = v.get("Type").and_then(|t| t.as_str()) else { continue };
        // "8.202GB (38%)" → the number before the parenthesis.
        let reclaimable = v
            .get("Reclaimable")
            .and_then(|r| r.as_str())
            .and_then(|s| parse_human_bytes(s.split('(').next().unwrap_or("").trim()))
            .unwrap_or(0);
        push(
            candidates,
            &format!("docker:{kind}"),
            "docker system df",
            reclaimable,
            docker_reclaim_cmd(kind),
        );
    }
}

fn docker_reclaim_cmd(kind: &str) -> &'static str {
    match kind {
        "Images" => "docker image prune -a",
        "Containers" => "docker container prune",
        "Local Volumes" => "docker volume prune",
        _ => "docker builder prune",
    }
}

/// "21.5GB" / "936.3MB" / "155B" → bytes. `None` when unparseable.
fn parse_human_bytes(s: &str) -> Option<u64> {
    let (num, mult) = match s.chars().last() {
        Some('B') | Some('b') => {
            let body = &s[..s.len() - 1];
            match body.chars().last() {
                Some('K') | Some('k') => (&body[..body.len() - 1], 1024_f64),
                Some('M') | Some('m') => (&body[..body.len() - 1], 1024_f64.powi(2)),
                Some('G') | Some('g') => (&body[..body.len() - 1], 1024_f64.powi(3)),
                Some('T') | Some('t') => (&body[..body.len() - 1], 1024_f64.powi(4)),
                _ => (body, 1_f64),
            }
        }
        _ => (s, 1_f64),
    };
    num.trim().parse::<f64>().ok().map(|n| (n * mult) as u64)
}

fn run_command(bin: &str, args: &[&str]) -> Option<String> {
    let out = std::process::Command::new(bin).args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8(out.stdout).ok()?.trim().to_string();
    (!s.is_empty()).then_some(s)
}

/// Allocated bytes (st_blocks), so sparse VM images report what they'd
/// actually free — not their apparent length.
fn file_bytes(path: &Path) -> u64 {
    let Ok(meta) = std::fs::metadata(path) else { return 0 };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        return meta.blocks() * 512;
    }
    #[cfg(not(unix))]
    {
        meta.len()
    }
}

fn dir_size(root: &Path) -> u64 {
    let mut total = 0u64;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            } else if ft.is_dir() {
                stack.push(entry.path());
            } else if ft.is_file() {
                total += file_bytes(&entry.path());
            }
        }
    }
    total
}

/// (total, free) bytes of the volume holding `path`.
#[cfg(unix)]
fn volume_space(path: &Path) -> (u64, u64) {
    use std::os::unix::ffi::OsStrExt;
    let Some(cpath) = std::ffi::CString::new(path.as_os_str().as_bytes()).ok() else {
        return (0, 0);
    };
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(cpath.as_ptr(), &mut stat) } != 0 {
        return (0, 0);
    }
    let bsize = stat.f_frsize as u64;
    (stat.f_blocks as u64 * bsize, stat.f_bavail as u64 * bsize)
}

#[cfg(windows)]
fn volume_space(path: &Path) -> (u64, u64) {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut total = 0u64;
    let mut free = 0u64;
    if unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), std::ptr::null_mut(), &mut total, &mut free) } == 0 {
        return (0, 0);
    }
    (total, free)
}

#[cfg(not(any(unix, windows)))]
fn volume_space(_path: &Path) -> (u64, u64) {
    (0, 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_docker_human_sizes() {
        assert_eq!(parse_human_bytes("8.202GB"), Some((8.202_f64 * (1u64 << 30) as f64) as u64));
        assert_eq!(parse_human_bytes("936.3MB"), Some((936.3_f64 * (1u64 << 20) as f64) as u64));
        assert_eq!(parse_human_bytes("155B"), Some(155));
        assert_eq!(parse_human_bytes("38.1MB"), Some((38.1_f64 * (1u64 << 20) as f64) as u64));
        assert_eq!(parse_human_bytes(""), None);
        assert_eq!(parse_human_bytes("garbage"), None);
    }

    #[test]
    fn dir_size_skips_symlinks() {
        let root = std::env::temp_dir().join(format!("axn-ds-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::write(root.join("sub/f.bin"), vec![0u8; 4096]).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("/nonexistent-target", root.join("loop")).unwrap();
        let size = dir_size(&root);
        assert!(size >= 4096 && size < 64 * 1024, "size {size}");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn docker_kinds_map_to_prune_commands() {
        assert_eq!(docker_reclaim_cmd("Images"), "docker image prune -a");
        assert_eq!(docker_reclaim_cmd("Containers"), "docker container prune");
        assert_eq!(docker_reclaim_cmd("Local Volumes"), "docker volume prune");
        assert_eq!(docker_reclaim_cmd("Build Cache"), "docker builder prune");
    }
}
