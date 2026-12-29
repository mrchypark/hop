//! Persist measured missing lines only on a lossless HOP export snapshot.
use crate::export_lines::{load, validate_candidate};
use rhwp::document_core::validation::{ValidationWarning, WarningKind};
use rhwp::model::{
    control::Control,
    document::Document,
    paragraph::{LineSeg, Paragraph},
};
use rhwp::serializer::{serialize_hwpx_with_password_and_report, serialize_hwpx_with_report};

pub(crate) fn repair(bytes: &[u8], password: Option<&str>) -> Result<Option<Vec<u8>>, String> {
    let mut core = load(bytes, password)?;
    let warnings = &core.validation_report().warnings;
    if warnings.is_empty() {
        return Ok(None);
    }
    let mut body = Vec::new();
    let mut continued_cells = Vec::new();
    for w in warnings {
        if w.kind != WarningKind::LinesegArrayEmpty {
            return Ok(None);
        }
        let target = (w.section_idx, w.paragraph_idx);
        match w.cell_path {
            None => body.push(target),
            Some(c) if c.inner_para_idx > 0 => continued_cells.push(target),
            Some(_) => {}
        }
    }
    let warnings = warnings.clone();
    core.reflow_linesegs_on_demand();
    // rhwp's body vpos is section-cumulative, not page-relative (#5847).
    // Never promote a body row across a page boundary. Cells use local vpos.
    if !body.is_empty() && core.pages_covering_paragraphs(&body).as_deref() != Some(&[0]) {
        return Ok(None);
    }
    // A split table may reset cell coordinates at a fragment boundary.
    let pages = core.pages_covering_paragraphs(&continued_cells);
    if !continued_cells.is_empty() && !matches!(pages.as_deref(), Some([_])) {
        return Ok(None);
    }
    let mut document = core.hwpx_export_expected_document();
    drop(core);

    // At this point rhwp still suppresses synthetic rows. Require an exact
    // round trip *before* changing any flags, including metadata and assets.
    if !round_trips(bytes, &document, password)? {
        return Ok(None);
    }
    for warning in &warnings {
        if promote(&mut document, warning).is_none() {
            return Ok(None);
        }
    }
    let Some(candidate) = serialize(&document, password)? else {
        return Ok(None);
    };
    drop(document);
    validate_candidate(&load(bytes, password)?, candidate, password)
}

fn serialize(document: &Document, password: Option<&str>) -> Result<Option<Vec<u8>>, String> {
    let output = match password {
        Some(password) => serialize_hwpx_with_password_and_report(document, password.as_bytes()),
        None => serialize_hwpx_with_report(document),
    }
    .map_err(|_| "Cannot serialize HWPX line layout".to_owned())?;
    let (bytes, loss) = output.into_parts();
    Ok(loss.is_empty().then_some(bytes))
}

fn round_trips(bytes: &[u8], document: &Document, password: Option<&str>) -> Result<bool, String> {
    let Some(baseline) = serialize(document, password)? else {
        return Ok(false);
    };
    let Some(password) = password else {
        return Ok(baseline == bytes);
    };
    // Password packages use fresh IVs and salts. Compare the decrypted
    // packages, never ciphertext, and do not change an unprotected input.
    let decrypt = |data: &[u8]| {
        rhwp::password_crypto::decrypt_hwpx_package(data, password.as_bytes())
            .map_err(|_| "Cannot verify protected HWPX line layout".to_owned())
    };
    let Some(original) = decrypt(bytes)? else {
        return Ok(false);
    };
    Ok(decrypt(&baseline)?.as_ref() == Some(&original))
}

fn promote(document: &mut Document, warning: &ValidationWarning) -> Option<()> {
    let section = document.sections.get_mut(warning.section_idx)?;
    let body = section.paragraphs.get_mut(warning.paragraph_idx)?;
    let paragraph = if let Some(path) = warning.cell_path {
        let Control::Table(table) = body.controls.get_mut(path.table_ctrl_idx)? else {
            return None;
        };
        let cell = table.cell_at_mut(path.row, path.col)?;
        if (cell.row, cell.col) != (path.row, path.col)
            || path.inner_para_idx >= cell.paragraphs.len()
        {
            return None;
        }
        let (before, rest) = cell.paragraphs.split_at_mut(path.inner_para_idx);
        let p = rest.first_mut()?;
        if p.line_segs.first()?.vertical_pos != 0 {
            return None;
        }
        if let Some(previous) = before.last() {
            position_following_cell_line(previous, p, &document.doc_info.para_shapes)?;
        }
        p
    } else {
        body
    };
    if !measured(paragraph) {
        return None;
    }
    for line in &mut paragraph.line_segs {
        line.tag &= !LineSeg::TAG_IMPLEMENTATION_PROPERTY;
    }
    Some(())
}

// Reflow starts each cell paragraph at zero. For plain, gapless paragraphs,
// rhwp's cell_paragraph_flow_end is exactly the last measured line's advance.
// Warnings are visited in document order, so the previous origin is settled.
fn position_following_cell_line(
    previous: &Paragraph,
    current: &mut Paragraph,
    styles: &[rhwp::model::style::ParaShape],
) -> Option<()> {
    let last = previous.serializable_line_segs().last()?;
    if !previous.controls.is_empty()
        || !current.controls.is_empty()
        || previous.line_segs.len() != previous.serializable_line_segs().len()
        || last.tag & LineSeg::TAG_IMPLEMENTATION_PROPERTY != 0
        || last.line_height <= 0
        || current.cell_vpos_reset == Some(true)
        || styles.get(previous.para_shape_id as usize)?.spacing_after != 0
        || styles.get(current.para_shape_id as usize)?.spacing_before != 0
    {
        return None;
    }
    let advance = last.line_height.checked_add(last.line_spacing)?;
    if advance <= 0 {
        return None;
    }
    let start = last.vertical_pos.checked_add(advance)?;
    for line in &mut current.line_segs {
        line.vertical_pos = line.vertical_pos.checked_add(start)?;
    }
    Some(())
}

fn measured(p: &Paragraph) -> bool {
    let lines = p.serializable_line_segs();
    !p.text.is_empty()
        && !p.stored_text_partition_is_dirty()
        && p.source_line_seg_vertical_pos.is_none()
        && lines.len() == p.line_segs.len()
        && lines.first().is_some_and(|l| l.text_start == 0)
        && lines
            .windows(2)
            .all(|w| w[0].text_start < w[1].text_start && w[0].vertical_pos < w[1].vertical_pos)
        && lines.iter().all(|l| {
            l.tag & LineSeg::TAG_IMPLEMENTATION_PROPERTY != 0
                && l.tag & LineSeg::TAG_EMPTY_SEGMENT == 0
                && l.text_start < p.char_count
                && l.vertical_pos >= 0
                && l.segment_width > 0
                && l.text_height > 0
                && (1..=l.line_height).contains(&l.baseline_distance)
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rhwp::DocumentCore;

    fn sample() -> DocumentCore {
        let mut core = DocumentCore::new_empty();
        core.create_blank_document_native().unwrap();
        core.insert_text_native(0, 0, 0, "Title").unwrap();
        core.split_paragraph_native(0, 0, 5, None).unwrap();
        core.insert_text_native(0, 1, 0, "본문 Body").unwrap();
        core.split_paragraph_native(0, 1, 7, None).unwrap();
        core.apply_char_format_native(0, 0, 0, 5, r#"{"fontSize":1800}"#)
            .unwrap();
        core.add_bookmark_native(0, 1, 0, "mark").unwrap();
        core.create_table_native(0, 2, 0, 3, 3).unwrap();
        for index in 0..9 {
            core.insert_text_in_cell_native(0, 2, 0, index, 0, 0, "cell")
                .unwrap();
        }
        core
    }

    fn checked_repair(core: DocumentCore, expected_warnings: usize) -> DocumentCore {
        let bytes = core.export_hwpx_native().unwrap();
        let original = load(&bytes, None).unwrap();
        assert_eq!(
            original.validation_report().warnings.len(),
            expected_warnings
        );
        let repaired = repair(&bytes, None).unwrap().unwrap();
        let after = load(&repaired, None).unwrap();
        assert!(after.validation_report().is_empty());
        assert_eq!(after.page_count(), 1);
        assert!(repair(&repaired, None).unwrap().is_none());
        assert!(
            original.render_page_svg_native(0).unwrap() == after.render_page_svg_native(0).unwrap()
        );
        after
    }

    #[test]
    fn repairs_bookmark_and_nine_cells_without_moving_content() {
        let after = checked_repair(sample(), 10);
        assert!(after.get_bookmarks_native().unwrap().contains("mark"));
        let paragraphs = &after.document().sections[0].paragraphs;
        assert_eq!(paragraphs[0].line_segs[0].line_height, 1800);
        let body = &paragraphs[1].line_segs[0];
        assert_eq!(
            (body.vertical_pos, body.line_height, body.line_spacing),
            (2880, 1000, 600)
        );
        assert_eq!(body.tag, LineSeg::TAG_SINGLE_SEGMENT_LINE);
        let Control::Table(table) = &paragraphs[2].controls[0] else {
            panic!("missing table")
        };
        assert_eq!(table.cells.len(), 9);
        for cell in &table.cells {
            let line = &cell.paragraphs[0].line_segs[0];
            assert_eq!(
                (line.vertical_pos, line.line_height, line.baseline_distance),
                (0, 1000, 850)
            );
            assert!(line.segment_width > 0 && line.segment_width < body.segment_width);
        }
    }

    #[test]
    fn positions_following_cell_paragraph_without_changing_rendering() {
        let mut core = sample();
        core.split_paragraph_in_cell_native(0, 2, 0, 0, 0, 2, None)
            .unwrap();
        let after = checked_repair(core, 11);
        let Control::Table(table) = &after.document().sections[0].paragraphs[2].controls[0] else {
            panic!("missing table")
        };
        let paragraphs = &table.cells[0].paragraphs;
        assert_eq!(paragraphs[1].line_segs[0].vertical_pos, 1600);
    }

    #[test]
    fn declines_section_cumulative_body_positions_on_later_pages() {
        let mut core = DocumentCore::new_empty();
        core.create_blank_document_native().unwrap();
        core.insert_text_native(0, 0, 0, "TitleTestBody").unwrap();
        core.insert_page_break_native(0, 0, 5).unwrap();
        core.split_paragraph_native(0, 1, 4, None).unwrap();
        core.add_bookmark_native(0, 2, 0, "mark").unwrap();
        let bytes = core.export_hwpx_native().unwrap();
        let original = load(&bytes, None).unwrap();
        assert_eq!(original.page_count(), 2);
        assert_eq!(original.validation_report().warnings.len(), 1);
        assert!(repair(&bytes, None).unwrap().is_none());
    }

    #[test]
    fn protected_repair_requires_the_same_password() {
        let password = "test-password";
        let bytes = sample()
            .export_hwpx_native_with_password(password.as_bytes())
            .unwrap();
        let repaired = repair(&bytes, Some(password)).unwrap().unwrap();
        assert!(load(&repaired, None).is_err());
        assert!(load(&repaired, Some("wrong")).is_err());
        assert!(load(&repaired, Some(password))
            .unwrap()
            .validation_report()
            .is_empty());
    }

    #[test]
    fn declines_noncanonical_package_and_placeholder_lines() {
        let mut bytes = sample().export_hwpx_native().unwrap();
        bytes.extend_from_slice(b"extra data");
        assert!(repair(&bytes, None).unwrap().is_none());
        let mut core = load(&bytes, None).unwrap();
        core.reflow_linesegs_on_demand();
        let mut snapshot = core.hwpx_export_expected_document();
        let p = &mut snapshot.sections[0].paragraphs[1];
        assert!(measured(p));
        p.line_segs[0].line_height = 0;
        assert!(!measured(p));
    }
}
