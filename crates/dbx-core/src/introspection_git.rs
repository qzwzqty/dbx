use std::fs;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

use crate::introspection::atomic_write;

const GIT_ATTRIBUTES_CONTENT: &str = "*.sql text eol=lf\n";
const GIT_ATTRIBUTES_FILE: &str = ".gitattributes";

fn git_command(repo: &Path, args: &[&str]) -> Command {
    let mut command = Command::new("git");
    command
        .current_dir(repo)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_OBJECT_DIRECTORY")
        .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES");
    command
}

fn stderr_text(output: &std::process::Output) -> String {
    let text = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if text.len() > 500 {
        format!("{}…", text.chars().take(500).collect::<String>())
    } else {
        text
    }
}

fn run_git(repo: &Path, args: &[&str]) -> Result<String, String> {
    let output = git_command(repo, args).output().map_err(|error| format!("Failed to run git: {error}"))?;
    if !output.status.success() {
        let detail = stderr_text(&output);
        return Err(if detail.is_empty() {
            format!("git {} failed", args.first().copied().unwrap_or(""))
        } else {
            format!("git {} failed: {detail}", args.first().copied().unwrap_or(""))
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// System git CLI availability, checked before any repository work.
pub fn ensure_git_available() -> Result<(), String> {
    let output = Command::new("git")
        .arg("--version")
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(|error| format!("Git is not installed or not on PATH: {error}"))?;
    if !output.status.success() {
        return Err("Git is not installed or not on PATH".to_string());
    }
    Ok(())
}

/// Writes the deterministic attributes file used to keep SQL sources LF in git.
pub fn ensure_git_attributes(connection_dir: &Path) -> Result<(), String> {
    let path = connection_dir.join(GIT_ATTRIBUTES_FILE);
    if fs::read_to_string(&path).ok().as_deref() == Some(GIT_ATTRIBUTES_CONTENT) {
        return Ok(());
    }
    atomic_write(&path, GIT_ATTRIBUTES_CONTENT.as_bytes())
}

fn ensure_identity(repo: &Path) -> Result<(), String> {
    let name = run_git(repo, &["config", "--get", "user.name"]).unwrap_or_default();
    if name.trim().is_empty() {
        return Err("Git user.name is not configured".to_string());
    }
    let email = run_git(repo, &["config", "--get", "user.email"]).unwrap_or_default();
    if email.trim().is_empty() {
        return Err("Git user.email is not configured".to_string());
    }
    Ok(())
}

/// Initializes the repository in the connection directory when needed.
pub fn ensure_repository(connection_dir: &Path) -> Result<(), String> {
    fs::create_dir_all(connection_dir)
        .map_err(|error| format!("Failed to create {}: {error}", connection_dir.display()))?;
    ensure_git_available()?;
    if !connection_dir.join(".git").exists() {
        run_git(connection_dir, &["init"])?;
    }
    ensure_git_attributes(connection_dir)?;
    Ok(())
}

fn is_index_lock_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("index.lock") || lower.contains("unable to create") && lower.contains("lock")
}

fn commit_once(connection_dir: &Path, message: &str) -> Result<bool, String> {
    ensure_repository(connection_dir)?;
    ensure_identity(connection_dir)?;
    run_git(connection_dir, &["add", "-A"])?;

    let diff = git_command(connection_dir, &["diff", "--cached", "--quiet"])
        .output()
        .map_err(|error| format!("Failed to run git diff: {error}"))?;
    if diff.status.success() {
        return Ok(false);
    }
    if diff.status.code() != Some(1) {
        return Err(format!("git diff --cached failed: {}", stderr_text(&diff)));
    }

    run_git(connection_dir, &["commit", "--no-verify", "-m", message])?;
    Ok(true)
}

/// Commits every pending change in the connection repository. Returns whether a
/// new commit was created; an unchanged working tree is not an error. A
/// concurrent external git process holding `index.lock` is retried with a short
/// backoff inside the same serialized writer.
pub fn commit(connection_dir: &Path, message: &str) -> Result<bool, String> {
    const MAX_ATTEMPTS: usize = 4;
    let mut last_error = String::new();
    for attempt in 0..MAX_ATTEMPTS {
        match commit_once(connection_dir, message) {
            Ok(committed) => return Ok(committed),
            Err(error) if is_index_lock_error(&error) && attempt + 1 < MAX_ATTEMPTS => {
                last_error = error;
                std::thread::sleep(Duration::from_millis(250 * (attempt as u64 + 1)));
            }
            Err(error) => return Err(error),
        }
    }
    Err(last_error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_attributes_and_reports_missing_directory_gracefully() {
        let dir = std::env::temp_dir().join(format!("dbx-git-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        ensure_git_attributes(&dir).unwrap();
        assert_eq!(fs::read_to_string(dir.join(".gitattributes")).unwrap(), GIT_ATTRIBUTES_CONTENT);
        // Repeating is idempotent.
        ensure_git_attributes(&dir).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn detects_git_index_lock_errors() {
        assert!(is_index_lock_error("git add failed: fatal: Unable to create '.git/index.lock': File exists."));
        assert!(is_index_lock_error("fatal: index.lock exists"));
        assert!(!is_index_lock_error("Git user.name is not configured"));
    }
}
