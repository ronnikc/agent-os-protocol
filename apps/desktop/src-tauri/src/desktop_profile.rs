// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! Desktop profile copies. Never activate a partial copy or restore over an existing directory.
//! The snapshot format is shared with packages/relay/src/migration-reader.ts.
use super::{inspect_migration_status, SnapshotRestoreReport};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

type Inventory = BTreeMap<String, String>;
const SCHEMA: &str = "agent-os-profile-snapshot/v1";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    schema: String,
    files: Inventory,
    manifest_sha256: String,
    source_schema_version: u32,
}

fn check(ok: bool) -> io::Result<()> {
    if ok { Ok(()) } else { Err(io::Error::from(io::ErrorKind::InvalidData)) }
}

fn inventory(root: &Path, original: bool) -> io::Result<Inventory> {
    check(root.symlink_metadata()?.file_type().is_dir())?;
    let mut result = Inventory::new();
    let mut stack = vec![root.to_owned()];
    let mut buffer = vec![0; 65536];
    while let Some(parent) = stack.pop() {
        for item in fs::read_dir(&parent)? {
            let entry = item?;
            let path = entry.path();
            let relative = path.strip_prefix(root).map_err(|_| io::ErrorKind::InvalidData)?;
            let rel = relative.to_str().ok_or(io::ErrorKind::InvalidData)?;
            #[cfg(not(windows))]
            check(!rel.contains('\\'))?;
            let name = rel.replace('\\', "/");
            // Recovery directories and the OS webview cache are not Workbench data.
            if original && matches!(name.as_str(), "profile-backups" | "profile-restored" |
                "profile.staging" | "profile-v3" | "EBWebView") { continue; }
            let kind = entry.file_type()?;
            if kind.is_dir() {
                stack.push(path);
                continue;
            }
            check(kind.is_file())?;
            let mut file = fs::File::open(path)?;
            let mut digest = Sha256::new();
            loop {
                let n = file.read(&mut buffer)?;
                if n == 0 { break; }
                digest.update(&buffer[..n]);
            }
            result.insert(name, format!("{:x}", digest.finalize()));
        }
    }
    Ok(result)
}

fn checksum(files: &Inventory) -> io::Result<String> {
    // JS Array.sort compares UTF-16 code units. Keep non-ASCII filenames interoperable.
    let mut entries: Vec<_> = files.iter().collect();
    entries.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    let bytes = serde_json::to_vec(&entries)?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

fn subdir(root: &Path, name: &str) -> io::Result<PathBuf> {
    let path = root.join(name);
    if !path.try_exists()? { fs::create_dir(&path)?; }
    check(path.symlink_metadata()?.file_type().is_dir())?;
    Ok(path)
}

fn verified_copy(source: &Path, destination: &Path, files: &Inventory) -> io::Result<()> {
    fs::create_dir(destination)?;
    for rel in files.keys() {
        let dst = destination.join(rel);
        fs::create_dir_all(dst.parent().ok_or(io::ErrorKind::InvalidInput)?)?;
        fs::copy(source.join(rel), dst)?;
    }
    check(inventory(destination, false)? == *files)
}

fn unique_label() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos().to_string()
}

fn upgrade(root: &Path) -> io::Result<()> {
    let report = inspect_migration_status(root);
    check(report.status == "upgrade_available")?;
    let source = inventory(root, true)?;
    check(!source.is_empty())?;
    let backups = subdir(root, "profile-backups")?;
    let snapshot_name = format!("profile-backup-pre-6.3.0-{}", unique_label());
    let snapshot = backups.join(&snapshot_name);
    fs::create_dir(&snapshot)?;
    let files = snapshot.join("files");
    verified_copy(root, &files, &source)?;
    let manifest = Manifest {
        schema: SCHEMA.into(),
        manifest_sha256: checksum(&source)?,
        files: source,
        source_schema_version: report.profile_schema_version,
    };
    fs::write(snapshot.join("snapshot-manifest.json"), serde_json::to_vec(&manifest)?)?;

    let stage = root.join("profile.staging");
    let target = root.join("profile-v3");
    check(!target.try_exists()?)?;
    verified_copy(&files, &stage, &manifest.files)?;
    // Consent, work, receipts and opaque vaults were copied byte for byte. Change only the descriptor.
    let meta_path = stage.join("profile-meta.json");
    let mut meta = if meta_path.try_exists()? {
        serde_json::from_slice::<serde_json::Value>(&fs::read(&meta_path)?)?
    } else { serde_json::json!({}) };
    check(meta.is_object())?;
    meta["profileSchemaVersion"] = 3.into();
    meta["migratedFromSchemaVersion"] = report.profile_schema_version.into();
    meta["snapshotName"] = snapshot_name.into();
    meta["workAdmission"] = "closed".into();
    meta["walletLocked"] = true.into();
    fs::write(&meta_path, serde_json::to_vec(&meta)?)?;
    check(serde_json::from_slice::<serde_json::Value>(&fs::read(&meta_path)?)? == meta)?;
    check(inventory(root, true)? == manifest.files)?;
    fs::rename(stage, target)
}

pub(super) fn prepare(root: &Path) -> Result<(), String> {
    upgrade(root).map_err(|_| "Profile copy could not be verified. Keep the original and recheck the copy.".to_string())
}

fn restore(root: &Path, name: &str) -> io::Result<SnapshotRestoreReport> {
    check(!name.is_empty() && name != "." && name != ".." &&
        name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')))?;
    let backups = root.join("profile-backups");
    check(backups.symlink_metadata()?.file_type().is_dir())?;
    let snapshot = backups.join(name);
    check(snapshot.symlink_metadata()?.file_type().is_dir())?;
    let descriptor = snapshot.join("snapshot-manifest.json");
    check(descriptor.symlink_metadata()?.file_type().is_file())?;
    let manifest: Manifest = serde_json::from_slice(&fs::read(descriptor)?)?;
    let source = snapshot.join("files");
    let actual = inventory(&source, false)?;
    check(manifest.schema == SCHEMA && manifest.source_schema_version <= 3 &&
        !actual.is_empty() && manifest.files == actual && checksum(&actual)? == manifest.manifest_sha256)?;
    let copies = subdir(root, "profile-restored")?;
    let target = copies.join(name);
    check(!target.try_exists()?)?;
    let stage = copies.join(format!(".restore-{}", unique_label()));
    verified_copy(&source, &stage, &actual)?;
    fs::rename(stage, target)?;
    Ok(SnapshotRestoreReport {
        ok: true, snapshot_name: name.into(), restored_files: actual.len(),
        work_admission: "closed".into(), wallet_state: "locked".into(),
        message: "Verified an isolated recovery copy. The active profile has not changed.".into(),
    })
}

pub(super) fn restore_named(root: &Path, name: &str) -> Result<SnapshotRestoreReport, String> {
    restore(root, name).map_err(|_| "Recovery copy unavailable. Check the snapshot and any existing restore directory.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verified_upgrade_and_isolated_restore_reject_changed_payloads() {
        let root = std::env::temp_dir().join(format!("profile-copy-{}", unique_label()));
        fs::create_dir(&root).unwrap();
        let original = br#"{"profileSchemaVersion":2}"#;
        fs::write(root.join("profile-meta.json"), original).unwrap();
        fs::write(root.join("tasks.jsonl"), b"example").unwrap();
        prepare(&root).unwrap();
        let status = inspect_migration_status(&root);
        assert_eq!(status.status, "current");
        assert_eq!(fs::read(root.join("profile-meta.json")).unwrap(), original.to_vec());
        assert_eq!(fs::read(root.join("profile-v3/tasks.jsonl")).unwrap(), b"example".to_vec());
        assert!(prepare(&root).is_err());
        let name = &status.available_snapshots[0];
        let payload = root.join("profile-backups").join(name).join("files/tasks.jsonl");
        fs::write(&payload, b"changed").unwrap();
        assert!(restore_named(&root, name).is_err());
        assert!(!root.join("profile-restored").exists());
        fs::write(&payload, b"example").unwrap();
        assert_eq!(restore_named(&root, name).unwrap().restored_files, 2);
        assert!(restore_named(&root, name).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
