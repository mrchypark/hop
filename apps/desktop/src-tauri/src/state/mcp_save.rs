//! Noninteractive saves use the editor's live export, not the tracking session's core.
use super::{
    editable_core_from_bytes, file_fingerprint_from_metadata, hash_bytes, hash_reader,
    stage_atomic_write, AppState, DocumentCore, DocumentFormat, DocumentSession,
    DocumentSessionManager, FileFingerprint, SaveResult,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use hop_rhwp_adapter::repair_export_lines;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;

const NO_FILE: &str = "No tracked file. Use hop_save_as.";
const INVALID_PATH: &str = "Invalid save path.";
const EXISTS: &str = "Save target already exists.";
const CHANGED: &str = "Source file changed, missing or unsafe.";
const INVALID_EXPORT: &str = "Invalid document export.";
const FAILED: &str = "Could not save document.";
const INACTIVE: &str = "Unknown or expired editor request.";

impl AppState {
    pub(crate) fn save_mcp_document(
        &self,
        doc_id: &str,
        expected_revision: u64,
        target_path: Option<String>,
        data: &str,
        is_active: impl Fn() -> bool,
    ) -> Result<SaveResult, String> {
        if !is_active() {
            return Err(INACTIVE.into());
        }
        let create = target_path.is_some();
        let path = {
            let mut sessions = self.sessions.lock().map_err(|_| FAILED)?;
            let session = checked_session(&mut sessions, doc_id, expected_revision)?;
            match target_path {
                Some(path) => PathBuf::from(path),
                None => session.source_path.clone().ok_or(NO_FILE)?,
            }
        };

        // Do not hold the application-wide session lock during parsing and staging.
        if !create {
            source_metadata(&path)?;
        }
        let format = target_format(&path)?;
        if create {
            match fs::symlink_metadata(&path) {
                Ok(_) => return Err(EXISTS.into()),
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(_) => return Err(INVALID_PATH.into()),
            }
        }
        let (bytes, core) = validated_export(format, data)?;
        let temp = stage_atomic_write(&path, &bytes).map_err(|_| FAILED)?;
        let hash = hash_bytes(&bytes);
        let staged =
            file_fingerprint_from_metadata(temp.as_file().metadata().map_err(|_| FAILED)?, hash)
                .map_err(|_| FAILED)?;

        let mut sessions = self.sessions.lock().map_err(|_| FAILED)?;
        let session = checked_session(&mut sessions, doc_id, expected_revision)?;
        // Parsing, staging and source checks may outlive the activation. Verify
        // the same request again at publication without holding a bridge lock.
        let file = persist(temp, &path, create, session, is_active)?;
        // Nothing after publication should turn a successful save into a retry.
        session.source_fingerprint = Some(
            file.metadata()
                .and_then(|meta| file_fingerprint_from_metadata(meta, hash))
                .unwrap_or(staged),
        );
        session.source_path = Some(path);
        session.source_format = format;
        session.accept_saved_core(Some(core));
        Ok(session.save_result())
    }
}

fn checked_session<'a>(
    sessions: &'a mut DocumentSessionManager,
    id: &str,
    revision: u64,
) -> Result<&'a mut DocumentSession, String> {
    let session = sessions
        .session_mut(id)
        .map_err(|_| "Document not found.")?;
    session
        .check_revision(Some(revision))
        .map_err(|_| "Document revision changed.")?;
    Ok(session)
}

fn target_format(path: &Path) -> Result<DocumentFormat, String> {
    let raw = path.to_str().ok_or(INVALID_PATH)?;
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or(INVALID_PATH)?;
    if !path.is_absolute()
        || !raw.ends_with(name)
        || raw.chars().any(char::is_control)
        || !path.parent().is_some_and(Path::is_dir)
    {
        return Err(INVALID_PATH.into());
    }
    #[cfg(windows)]
    if name.contains(':') {
        return Err(INVALID_PATH.into()); // Never write an NTFS alternate stream.
    }
    DocumentFormat::from_path(path).map_err(|_| INVALID_PATH.into())
}

fn validated_export(format: DocumentFormat, data: &str) -> Result<(Vec<u8>, DocumentCore), String> {
    let bytes = STANDARD.decode(data).map_err(|_| INVALID_EXPORT)?;
    let kind = match format {
        DocumentFormat::Hwp if bytes.starts_with(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1") => "hwp",
        DocumentFormat::Hwpx if bytes.starts_with(b"PK\x03\x04") => "hwpx",
        _ => return Err(INVALID_EXPORT.into()),
    };
    let bytes = repair_export_lines(&bytes, kind, None)
        .map_err(|_| INVALID_EXPORT)?
        .unwrap_or(bytes);
    let core = editable_core_from_bytes(&bytes, INVALID_EXPORT, INVALID_EXPORT)
        .map_err(|_| INVALID_EXPORT)?;
    if core.document().sections.is_empty() || core.document().header.encrypted {
        return Err(INVALID_EXPORT.into());
    }
    Ok((bytes, core))
}

fn persist(
    temp: NamedTempFile,
    path: &Path,
    create: bool,
    session: &DocumentSession,
    is_active: impl FnOnce() -> bool,
) -> Result<fs::File, String> {
    if create {
        if !is_active() {
            return Err(INACTIVE.into());
        }
        // Reject a concurrent creator even if the initial existence check passed.
        return temp
            .persist_noclobber(path)
            .map_err(|e| match e.error.kind() {
                ErrorKind::AlreadyExists => EXISTS.into(),
                _ => FAILED.into(),
            });
    }
    let baseline = session.source_fingerprint.as_ref().ok_or(CHANGED)?;
    if session.source_path.as_deref() != Some(path) {
        return Err(CHANGED.into());
    }
    source_metadata(path)?;
    let mut file = fs::File::open(path).map_err(|_| CHANGED)?;
    verify_open_source(&mut file, path, baseline)?;
    if !is_active() {
        return Err(INACTIVE.into());
    }
    temp.persist(path).map_err(|_| FAILED.into())
}

// Fingerprint one open file. An external rename can leave that handle pointing
// at the old contents while the destination now names an unrelated regular file.
fn verify_open_source(
    file: &mut fs::File,
    path: &Path,
    baseline: &FileFingerprint,
) -> Result<(), &'static str> {
    let before = file.metadata().map_err(|_| CHANGED)?;
    let hash = hash_reader(file).map_err(|_| CHANGED)?;
    let current = source_metadata(path)?;
    if !before.is_file()
        || before.len() != current.len()
        || before.modified().map_err(|_| CHANGED)? != current.modified().map_err(|_| CHANGED)?
        || !same_file_identity(&before, &current)
        || &file_fingerprint_from_metadata(current, hash).map_err(|_| CHANGED)? != baseline
    {
        return Err(CHANGED);
    }
    Ok(())
}

#[cfg(unix)]
fn same_file_identity(before: &fs::Metadata, after: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    (
        before.dev(),
        before.ino(),
        before.ctime(),
        before.ctime_nsec(),
    ) == (after.dev(), after.ino(), after.ctime(), after.ctime_nsec())
}

#[cfg(windows)]
fn same_file_identity(before: &fs::Metadata, after: &fs::Metadata) -> bool {
    // Stable std exposes creation time for both handle and path metadata.
    use std::os::windows::fs::MetadataExt;
    before.creation_time() == after.creation_time()
}

fn source_metadata(path: &Path) -> Result<fs::Metadata, &'static str> {
    let meta = fs::symlink_metadata(path).map_err(|_| CHANGED)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(CHANGED); // FILE_ATTRIBUTE_REPARSE_POINT
        }
    }
    meta.is_file().then_some(meta).ok_or(CHANGED)
}

#[cfg(test)]
mod tests;
