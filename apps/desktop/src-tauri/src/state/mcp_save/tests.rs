use super::*;
use crate::state::file_fingerprint;
use tempfile::tempdir;

fn live_export(format: DocumentFormat) -> String {
    let mut doc = DocumentCore::new_empty();
    doc.create_blank_document_native().unwrap();
    doc.insert_text_native(0, 0, 0, "편집 중").unwrap();
    doc.add_bookmark_native(0, 0, 1, "mark").unwrap();
    let bytes = match format {
        DocumentFormat::Hwp => doc.export_hwp_with_adapter_snapshot().unwrap(),
        DocumentFormat::Hwpx => doc.export_hwpx_native().unwrap(),
    };
    assert_eq!(
        DocumentCore::from_bytes(&bytes)
            .unwrap()
            .validation_report()
            .len(),
        1
    );
    STANDARD.encode(bytes)
}

fn new_document(state: &AppState) -> String {
    let mut sessions = state.sessions.lock().unwrap();
    let id = sessions.create_document().unwrap().doc_id;
    sessions.mark_document_dirty(&id).unwrap();
    sessions
        .session_mut(&id)
        .unwrap()
        .page_svg_cache
        .insert(0, (1, "old".into()));
    id
}

fn target(path: &Path) -> Option<String> {
    Some(path.to_str().unwrap().to_owned())
}

#[test]
fn save_as_rebinds_same_id_and_save_uses_live_bytes_for_both_formats() {
    let dir = tempdir().unwrap();
    let state = AppState::default();
    let id = new_document(&state);
    let mut revision = 1;
    for (name, format) in [
        ("첫 파일.HWP", DocumentFormat::Hwp),
        ("second.hwpx", DocumentFormat::Hwpx),
    ] {
        let path = dir.path().join(name);
        let data = live_export(format);
        for destination in [target(&path), None] {
            let saved = state
                .save_mcp_document(&id, revision, destination, &data, || true)
                .unwrap();
            revision += 1;
            assert_eq!(saved.revision, revision);
            assert_eq!(saved.doc_id, id);
            assert_eq!(saved.format, format);
            assert_eq!(saved.source_path, target(&path));
            assert!(!saved.dirty);
            let bytes = fs::read(&path).unwrap();
            let reopened = DocumentCore::from_bytes(&bytes).unwrap();
            assert!(reopened.validation_report().is_empty());
            assert_eq!(
                reopened.document().sections[0].paragraphs[0].text,
                "편집 중"
            );
            let sessions = state.sessions.lock().unwrap();
            let session = sessions.session(&id).unwrap();
            assert_eq!(
                session.source_fingerprint,
                Some(file_fingerprint(&path).unwrap())
            );
            assert!(session.page_svg_cache.is_empty());
            assert_eq!(session.page_count, reopened.page_count());
            assert_eq!(
                session.core.as_ref().unwrap().document().sections[0].paragraphs[0].text,
                "편집 중"
            );
        }
    }
}

#[test]
fn rejects_invalid_state_paths_and_bytes_before_publication() {
    let dir = tempdir().unwrap();
    let state = AppState::default();
    let id = new_document(&state);
    let path = dir.path().join("private-name.hwp");
    let encoded = live_export(DocumentFormat::Hwp);
    let save = |name: &str, rev, destination, data: &str| {
        state
            .save_mcp_document(name, rev, destination, data, || true)
            .unwrap_err()
    };
    assert_eq!(save(&id, 1, None, &encoded), NO_FILE);
    assert_eq!(
        save("private-id", 1, target(&path), &encoded),
        "Document not found."
    );
    assert_eq!(
        save(&id, 2, target(&path), &encoded),
        "Document revision changed."
    );
    for invalid in [
        PathBuf::from("relative.hwp"),
        dir.path().join("private-name.txt"),
        dir.path().join("private-name.hwp/"),
        dir.path().join("absent/private-name.hwpx"),
    ] {
        assert_eq!(save(&id, 1, target(&invalid), &encoded), INVALID_PATH);
    }
    for invalid in [
        "not base64".to_owned(),
        STANDARD.encode(b"invalid bytes"),
        STANDARD.encode(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"),
        live_export(DocumentFormat::Hwpx),
    ] {
        assert_eq!(save(&id, 1, target(&path), &invalid), INVALID_EXPORT);
    }
    assert_eq!(
        save(&id, 1, target(&path.with_extension("hwpx")), &encoded),
        INVALID_EXPORT
    );
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    let sessions = state.sessions.lock().unwrap();
    let session = sessions.session(&id).unwrap();
    assert!(session.dirty && session.source_path.is_none());
    assert_eq!(session.revision, 1);
    assert!(session.page_svg_cache.contains_key(&0));
}

#[test]
fn save_as_never_clobbers_even_when_the_target_appears_after_staging() {
    let dir = tempdir().unwrap();
    let state = AppState::default();
    let id = new_document(&state);
    let path = dir.path().join("reserved.hwp");
    let tmp = stage_atomic_write(&path, b"staged").unwrap();
    fs::write(&path, b"existing").unwrap();
    {
        let sessions = state.sessions.lock().unwrap();
        let session = sessions.session(&id).unwrap();
        assert_eq!(
            persist(tmp, &path, true, session, || true).unwrap_err(),
            EXISTS
        );
    }
    let data = live_export(DocumentFormat::Hwp);
    assert_eq!(
        state
            .save_mcp_document(&id, 1, target(&path), &data, || true)
            .unwrap_err(),
        EXISTS
    );
    assert_eq!(fs::read(&path).unwrap(), b"existing");
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn save_refuses_changed_missing_or_unverified_source_and_keeps_session() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("source.hwp");
    let state = AppState::default();
    fs::write(&path, b"original").unwrap();
    let id = {
        let mut sessions = state.sessions.lock().unwrap();
        let id = sessions
            .open_document_tracking(path.clone(), None)
            .unwrap()
            .doc_id;
        sessions.mark_document_dirty(&id).unwrap();
        id
    };
    let data = live_export(DocumentFormat::Hwp);
    let save = || {
        state
            .save_mcp_document(&id, 1, None, &data, || true)
            .unwrap_err()
    };
    fs::write(&path, b"external").unwrap();
    assert_eq!(save(), CHANGED);
    assert_eq!(fs::read(&path).unwrap(), b"external");
    fs::remove_file(&path).unwrap();
    assert_eq!(save(), CHANGED);
    assert!(!path.exists());
    fs::write(&path, b"original").unwrap();
    state
        .sessions
        .lock()
        .unwrap()
        .session_mut(&id)
        .unwrap()
        .source_fingerprint = None;
    assert_eq!(save(), CHANGED);
    assert_eq!(fs::read(&path).unwrap(), b"original");
    let sessions = state.sessions.lock().unwrap();
    let session = sessions.session(&id).unwrap();
    assert!(session.dirty && session.core.is_none());
    assert_eq!(session.revision, 1);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[cfg(unix)]
#[test]
fn replaced_file_with_same_size_and_mtime_is_not_the_hashed_source() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("source.hwp");
    fs::write(&path, b"original").unwrap();
    let baseline = file_fingerprint(&path).unwrap();
    let mut opened = fs::File::open(&path).unwrap();
    let replacement = stage_atomic_write(&path, b"external").unwrap();
    replacement
        .as_file()
        .set_modified(opened.metadata().unwrap().modified().unwrap())
        .unwrap();
    replacement.persist(&path).unwrap();
    assert_eq!(
        verify_open_source(&mut opened, &path, &baseline),
        Err(CHANGED)
    );
    assert_eq!(fs::read(path).unwrap(), b"external");
}

#[cfg(unix)]
#[test]
fn never_replaces_links_or_their_targets() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("link.hwp");
    let original = dir.path().join("actual.hwp");
    fs::write(&original, b"original").unwrap();
    std::os::unix::fs::symlink(&original, &path).unwrap();
    let state = AppState::default();
    let id = state
        .sessions
        .lock()
        .unwrap()
        .open_document_tracking(path.clone(), None)
        .unwrap()
        .doc_id;
    let data = live_export(DocumentFormat::Hwp);
    assert_eq!(
        state
            .save_mcp_document(&id, 1, None, &data, || true)
            .unwrap_err(),
        CHANGED
    );
    assert_eq!(fs::read(&original).unwrap(), b"original");
    fs::remove_file(&original).unwrap();
    assert_eq!(
        state
            .save_mcp_document(&id, 1, target(&path), &data, || true)
            .unwrap_err(),
        EXISTS
    );
    assert!(path.is_symlink());
    assert!(!original.exists());
}

#[test]
fn revoked_request_cannot_publish_a_staged_save_or_overwrite() {
    use std::cell::Cell;

    let dir = tempdir().unwrap();
    let state = AppState::default();
    let id = new_document(&state);
    let path = dir.path().join("revoked.hwp");
    let data = live_export(DocumentFormat::Hwp);
    let save = |destination, revision| {
        let active = Cell::new(true);
        state.save_mcp_document(&id, revision, destination, &data, || active.replace(false))
    };
    assert_eq!(
        state
            .save_mcp_document(&id, 1, target(&path), "invalid", || false)
            .unwrap_err(),
        INACTIVE
    );
    assert_eq!(save(target(&path), 1).unwrap_err(), INACTIVE);
    assert!(!path.exists());
    let saved = state
        .save_mcp_document(&id, 1, target(&path), &data, || true)
        .unwrap();
    let original = file_fingerprint(&path).unwrap();
    assert_eq!(save(None, saved.revision).unwrap_err(), INACTIVE);
    assert_eq!(file_fingerprint(&path).unwrap(), original);
    assert_eq!(dir.path().read_dir().unwrap().count(), 1);
}
