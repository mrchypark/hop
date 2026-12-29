use crate::{hwp_lines, hwpx_lines, DocumentCore};
use rhwp::model::{control::Control, paragraph::Paragraph};
use rhwp::parser::{detect_format, FileFormat};

/// Repair missing line records on an export copy. Keep the original bytes on
/// `None`; a format mismatch must never trigger a conversion.
pub fn repair_export_lines(
    bytes: &[u8],
    format: &str,
    password: Option<&str>,
) -> Result<Option<Vec<u8>>, String> {
    match (format, detect_format(bytes)) {
        ("hwp", FileFormat::Hwp) => {
            let Some(output) = hwp_lines::repair(bytes, password)? else {
                return Ok(None);
            };
            // The HWP record comparison uses a reflowed core. Compare rendered
            // lines against the original export, not that modified layout.
            let unchanged = same_pages(&load(bytes, password)?, &load(&output, password)?);
            Ok(unchanged.then_some(output))
        }
        ("hwpx", FileFormat::Hwpx) => hwpx_lines::repair(bytes, password),
        _ => Ok(None),
    }
}

pub(crate) fn load(bytes: &[u8], password: Option<&str>) -> Result<DocumentCore, String> {
    match password {
        Some(value) => DocumentCore::from_bytes_with_password(bytes, value.as_bytes()),
        None => DocumentCore::from_bytes(bytes),
    }
    .map_err(|_| "Cannot open document for line layout verification".to_owned())
}

/// Compare rendered lines (including cells and equations) on each page.
/// Two failed extractions are not evidence that the page stayed the same.
pub(crate) fn same_pages(before: &DocumentCore, after: &DocumentCore) -> bool {
    let pages = before.page_count();
    pages == after.page_count()
        && (0..pages).all(|page| {
            matches!(
                (before.extract_page_text_native(page), after.extract_page_text_native(page)),
                (Ok(a), Ok(b)) if a == b
            )
        })
}

/// Reopen the serialized candidate: in-memory reflow clears the report even
/// when a serializer leaves the line records out of its output.
pub(crate) fn validate_candidate(
    original: &DocumentCore,
    candidate: Vec<u8>,
    password: Option<&str>,
) -> Result<Option<Vec<u8>>, String> {
    let reopened = load(&candidate, password)?;
    if !reopened.validation_report().is_empty() || !same_pages(original, &reopened) {
        return Ok(None);
    }
    let before = &original.document().sections;
    let after = &reopened.document().sections;
    let unchanged = before.len() == after.len()
        && before
            .iter()
            .zip(after)
            .all(|(a, b)| same_paragraphs(&a.paragraphs, &b.paragraphs));
    Ok(unchanged.then_some(candidate))
}

fn same_paragraphs(before: &[Paragraph], after: &[Paragraph]) -> bool {
    before.len() == after.len()
        && before.iter().zip(after).all(|(a, b)| {
            a.text == b.text
                && a.controls.len() == b.controls.len()
                && a.controls
                    .iter()
                    .zip(&b.controls)
                    .all(|(x, y)| same_control(x, y))
        })
}

fn same_control(before: &Control, after: &Control) -> bool {
    match (before, after) {
        (Control::Bookmark(a), Control::Bookmark(b)) => a.name == b.name,
        (Control::Equation(a), Control::Equation(b)) => a.script == b.script,
        (Control::Table(a), Control::Table(b)) => {
            a.row_count == b.row_count
                && a.col_count == b.col_count
                && a.cells.len() == b.cells.len()
                && a.cells.iter().zip(&b.cells).all(|(x, y)| {
                    (x.row, x.col, x.row_span, x.col_span) == (y.row, y.col, y.row_span, y.col_span)
                        && same_paragraphs(&x.paragraphs, &y.paragraphs)
                })
        }
        _ => std::mem::discriminant(before) == std::mem::discriminant(after),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rhwp::document_core::validation::WarningKind;

    fn sample() -> DocumentCore {
        let mut core = DocumentCore::new_empty();
        core.create_blank_document_native().unwrap();
        core.insert_text_native(0, 0, 0, "본문").unwrap();
        core.split_paragraph_native(0, 0, 2, None).unwrap();
        core.add_bookmark_native(0, 0, 1, "anchor").unwrap();
        core.create_table_native(0, 1, 0, 3, 3).unwrap();
        for i in 0..9 {
            core.insert_text_in_cell_native(0, 1, 0, i, 0, 0, &format!("cell {i}"))
                .unwrap();
        }
        core
    }

    #[test]
    fn repaired_exports_reopen_clean_and_need_no_second_pass() {
        let core = sample();
        for (format, count, input) in [
            ("hwp", 1, core.export_hwp_with_adapter().unwrap()),
            ("hwpx", 10, core.export_hwpx_native().unwrap()),
        ] {
            let before = DocumentCore::from_bytes(&input).unwrap();
            let warnings = &before.validation_report().warnings;
            assert_eq!(warnings.len(), count, "{format}");
            assert!(warnings
                .iter()
                .all(|w| w.kind == WarningKind::LinesegArrayEmpty));
            let output = repair_export_lines(&input, format, None)
                .unwrap()
                .expect(format);
            assert_eq!(detect_format(&output), detect_format(&input));
            let after = DocumentCore::from_bytes(&output).unwrap();
            assert!(after.validation_report().is_empty());
            assert!(same_pages(&before, &after), "{format}");
            assert_eq!(
                before.get_bookmarks_native().unwrap(),
                after.get_bookmarks_native().unwrap()
            );
            let paras = &after.document().sections[0].paragraphs;
            assert_eq!(paras[0].text, "본문");
            let Control::Table(table) = &paras[1].controls[0] else {
                panic!("missing table")
            };
            assert_eq!(table.cells.len(), 9);
            for (i, cell) in table.cells.iter().enumerate() {
                assert_eq!(cell.paragraphs[0].text, format!("cell {i}"));
            }
            assert!(repair_export_lines(&output, format, None)
                .unwrap()
                .is_none());
        }
    }

    fn two_pages(split: usize) -> DocumentCore {
        let mut core = DocumentCore::new_empty();
        core.create_blank_document_native().unwrap();
        core.insert_text_native(0, 0, 0, "abcdef").unwrap();
        core.insert_page_break_native(0, 0, split).unwrap();
        assert_eq!(core.page_count(), 2);
        core
    }

    #[test]
    fn rejects_moved_page_boundary_even_when_all_text_is_preserved() {
        assert!(!same_pages(&two_pages(2), &two_pages(3)));
    }

    #[test]
    fn checks_text_beyond_the_first_page() {
        let before = two_pages(2);
        let mut after = two_pages(2);
        assert!(same_pages(&before, &after));
        after.insert_text_native(0, 1, 0, "change").unwrap();
        assert_eq!(before.page_count(), after.page_count());
        assert!(!same_pages(&before, &after));
    }

    #[test]
    fn wrong_format_or_changed_cell_cannot_replace_the_export() {
        let mut core = sample();
        let input = core.export_hwp_with_adapter().unwrap();
        assert!(repair_export_lines(&input, "hwpx", None).unwrap().is_none());
        let candidate = repair_export_lines(&input, "hwp", None).unwrap().unwrap();
        core.insert_text_in_cell_native(0, 1, 0, 8, 0, 0, "new")
            .unwrap();
        assert!(validate_candidate(&core, candidate, None)
            .unwrap()
            .is_none());
    }
}
