//! HWP5 keeps the original section records on load. Use them as a lossless
//! check on the native writer: layout repair must not rewrite other records.
use crate::export_lines::load;
use rhwp::document_core::validation::WarningKind;
use rhwp::parser::{
    cfb_reader::{root_clsid, CfbReader},
    record::Record,
    tags::{HWPTAG_PARA_HEADER, HWPTAG_PARA_LINE_SEG},
};
use rhwp::serializer::record_writer::write_records;
use std::collections::BTreeSet;

const LINE_TAGS: &str = "/RhwpLineSegTags";

pub(crate) fn repair(bytes: &[u8], password: Option<&str>) -> Result<Option<Vec<u8>>, String> {
    let mut core = load(bytes, password)?;
    let warnings = &core.validation_report().warnings;
    let header = &core.document().header;
    // Limit rewriting to ordinary exports (compression and password bits only).
    if warnings.is_empty()
        || warnings.iter().any(|w| {
            // Reflow positions the first cell paragraph, not its successors.
            w.kind != WarningKind::LinesegArrayEmpty
                || w.cell_path.is_some_and(|path| path.inner_para_idx != 0)
        })
        || header.encrypted != password.is_some()
        || header.distribution
        || header.flags & !0x03 != 0
    {
        return Ok(None);
    }

    let missing = warnings.len();
    let pages = core.page_count();
    if core.reflow_linesegs_on_demand() != missing || core.page_count() != pages {
        return Ok(None);
    }
    let output = match password {
        Some(value) => {
            core.export_hwp_with_adapter_snapshot_with_password_and_report(value.as_bytes())
        }
        None => core.export_hwp_with_adapter_snapshot_with_report(),
    }
    .map_err(|_| "Cannot serialize HWP line layout".to_owned())?;
    if !output.content_loss().is_empty() {
        return Ok(None);
    }
    let candidate = output.into_bytes();
    let reopened = load(&candidate, password)?;
    let before = &core.document().sections;
    let after = &reopened.document().sections;
    if !reopened.validation_report().is_empty()
        || reopened.page_count() != pages
        || before.len() != after.len()
        || !before.iter().zip(after).all(|(a, b)| {
            matches!((&a.raw_stream, &b.raw_stream), (Some(old), Some(new)) if lines_only(old, new))
        })
        || !other_streams_unchanged(bytes, &candidate, before.len())
    {
        return Ok(None);
    }
    Ok(Some(candidate))
}

// The writer updates the section digests in RhwpLineSegTags. Everything else
// outside the checked BodyText streams, including encrypted resources, must
// have exactly the same payload as before.
fn other_streams_unchanged(bytes: &[u8], candidate: &[u8], sections: usize) -> bool {
    let (Ok(mut old), Ok(mut new)) = (CfbReader::open(bytes), CfbReader::open(candidate)) else {
        return false;
    };
    let mut paths = BTreeSet::from_iter(old.list_streams());
    if paths != BTreeSet::from_iter(new.list_streams())
        || root_clsid(bytes) != root_clsid(candidate)
    {
        return false;
    }
    for index in 0..sections {
        if !paths.remove(&format!("/BodyText/Section{index}")) {
            return false;
        }
    }
    paths.remove(LINE_TAGS);
    paths.iter().all(|path| {
        matches!(
            (old.read_stream_raw_limited(path, bytes.len()), new.read_stream_raw_limited(path, bytes.len())),
            (Ok(a), Ok(b)) if a == b
        )
    })
}

// Compare decompressed records, not the parsed IR: the latter cannot prove
// that an unmodelled control, opaque field or trailing bytes were preserved.
fn lines_only(old: &[u8], new: &[u8]) -> bool {
    if old == new {
        return true;
    }
    let (Ok(original), Ok(updated)) = (Record::read_all(old), Record::read_all(new)) else {
        return false;
    };
    if write_records(&original) != old || write_records(&updated) != new {
        return false;
    }
    let mut original = original.iter();
    let mut pending = None;
    for record in updated {
        if let Some((level, size)) = pending {
            if record.level != level {
                return false;
            }
            if record.tag_id == HWPTAG_PARA_LINE_SEG {
                if record.data.len() != size {
                    return false;
                }
                pending = None;
                continue;
            }
        }
        let Some(previous) = original.next() else {
            return false;
        };
        if previous.tag_id != record.tag_id || previous.level != record.level {
            return false;
        }
        if previous.data != record.data {
            let Some(size) = added_lines(previous, &record) else {
                return false;
            };
            pending = Some((record.level + 1, size));
        }
    }
    pending.is_none() && original.next().is_none()
}

// PARA_HEADER offset 16 is the line count (u16); each LINE_SEG is 36 bytes.
fn added_lines(old: &Record, new: &Record) -> Option<usize> {
    if old.tag_id != HWPTAG_PARA_HEADER
        || old.data.get(16..18)? != [0, 0]
        || old.data[..16] != *new.data.get(..16)?
        || old.data[18..] != *new.data.get(18..)?
    {
        return None;
    }
    let count = u16::from_le_bytes([new.data[16], new.data[17]]);
    (count > 0).then_some(usize::from(count) * 36)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rhwp::DocumentCore;

    fn bookmarked(password: Option<&str>) -> Vec<u8> {
        let mut doc = DocumentCore::new_empty();
        doc.create_blank_document_native().unwrap();
        doc.insert_text_native(0, 0, 0, "가나다").unwrap();
        doc.add_bookmark_native(0, 0, 1, "표시").unwrap();
        match password {
            Some(p) => doc.export_hwp_with_adapter_snapshot_with_password_and_report(p.as_bytes()),
            None => doc.export_hwp_with_adapter_snapshot_with_report(),
        }
        .unwrap()
        .into_bytes()
    }

    #[test]
    fn repairs_bookmark_on_a_copy_and_skips_clean_output() {
        for password in [None, Some("test-only")] {
            let input = bookmarked(password);
            let before = load(&input, password).unwrap();
            assert_eq!(before.validation_report().len(), 1);
            let output = repair(&input, password).unwrap().unwrap();
            let after = load(&output, password).unwrap();
            assert!(after.validation_report().is_empty());
            assert_eq!(
                after.get_bookmarks_native().unwrap(),
                before.get_bookmarks_native().unwrap()
            );
            assert_eq!(after.document().sections[0].paragraphs[0].text, "가나다");
            assert!(repair(&output, password).unwrap().is_none());
            if password.is_some() {
                assert!(DocumentCore::from_bytes(&output).is_err());
            }
        }
    }

    #[test]
    fn refuses_a_password_change_and_sanitizes_read_errors() {
        assert!(repair(&bookmarked(None), Some("test-only"))
            .unwrap()
            .is_none());
        let encrypted = bookmarked(Some("test-only"));
        assert!(repair(&encrypted, None).is_err());
        let error = repair(&encrypted, Some("not-the-password")).unwrap_err();
        assert!(!error.contains("not-the-password"));
        assert!(!error.contains("가나다"));
    }

    #[test]
    fn rejects_changes_to_existing_records_and_unparsed_tail_bytes() {
        let input = bookmarked(None);
        let mut doc = load(&input, None).unwrap();
        let mut old = doc.document().sections[0].raw_stream.clone().unwrap();
        assert_eq!(doc.reflow_linesegs_on_demand(), 1);
        let output = doc.export_hwp_with_adapter_snapshot().unwrap();
        let out = load(&output, None).unwrap();
        let new = out.document().sections[0].raw_stream.as_ref().unwrap();
        assert!(lines_only(&old, new));
        old.push(0);
        assert!(!lines_only(&old, new));
        old.pop();
        let mut records = Record::read_all(new).unwrap();
        let text = records
            .iter_mut()
            .find(|r| r.tag_id == rhwp::parser::tags::HWPTAG_PARA_TEXT)
            .unwrap();
        text.data[0] ^= 1;
        assert!(!lines_only(&old, &write_records(&records)));
    }
}
