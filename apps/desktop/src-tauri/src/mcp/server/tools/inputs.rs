use rmcp::model::JsonObject;
use serde_json::{json, Value};
use std::path::Path;

use crate::state::DocumentFormat;

pub(super) struct Field(pub &'static str, pub Input);

pub(super) enum Input {
    Identifier,
    SavePath,
    Text,
    Integer { min: u32, max: u32, default: u32 },
    Filter,
    Operation,
    Params,
    Batch,
    Format,
    Data,
}

pub(super) const WINDOW: Field = Field("windowLabel", Input::Identifier);
pub(super) const DOCUMENT: Field = Field("documentId", Input::Identifier);
pub(super) const OPERATION: Field = Field("operation", Input::Operation);
pub(super) const PARAMS: Field = Field("params", Input::Params);
pub(super) const INDEX: Input = Input::Integer {
    min: 0,
    max: u32::MAX,
    default: 0,
};
const CALL: &[Field] = &[OPERATION, PARAMS];
const MAX_TEXT_BYTES: usize = 16_384;
const MAX_LINES: usize = 100;
const MAX_BATCH: usize = 32;
const MAX_IMPORT_BYTES: usize = 8 * 1024 * 1024;
const INVALID: &str = "Invalid HOP tool arguments";

pub(super) fn schema(fields: &[Field]) -> JsonObject {
    let mut properties = JsonObject::new();
    let mut required = Vec::new();
    for Field(name, input) in fields {
        let mut spec = input.schema();
        if let Some(value) = input.default_value() {
            spec["default"] = value;
        } else {
            required.push(*name);
        }
        properties.insert((*name).into(), spec);
    }
    JsonObject::from_iter([
        ("type".into(), json!("object")),
        ("properties".into(), Value::Object(properties)),
        ("required".into(), json!(required)),
        ("additionalProperties".into(), json!(false)),
    ])
}

pub(super) fn validate(fields: &[Field], args: &mut JsonObject) -> Result<(), &'static str> {
    for Field(name, input) in fields {
        if !args.contains_key(*name) {
            if let Some(default) = input.default_value() {
                args.insert((*name).into(), default);
            }
        }
        input.check(name, args.get_mut(*name).ok_or_else(|| input.error(name))?)?;
    }
    // All fields are now present, so any extra key is undeclared.
    if args.len() != fields.len() {
        return Err(INVALID);
    }
    Ok(())
}

impl Input {
    fn default_value(&self) -> Option<Value> {
        match self {
            Self::Integer { default, .. } => Some(json!(default)),
            Self::Filter => Some(json!("")),
            Self::Params => Some(json!({})),
            _ => None,
        }
    }

    fn schema(&self) -> Value {
        match self {
            Self::Identifier => json!({"type":"string","minLength":1}),
            Self::SavePath => json!({
                "type":"string","pattern":"[.][hH][wW][pP][xX]?$",
                "description":"Absolute path to a new .hwp or .hwpx file. The extension selects the format. Existing files are not replaced."
            }),
            Self::Text => json!({
                "type":"string","minLength":1,"maxLength":MAX_TEXT_BYTES,
                "description":"Plain text only. Tabs and CR, LF or CRLF line breaks are allowed; other ASCII controls are not."
            }),
            Self::Integer { min, max, .. } => json!({"type":"integer","minimum":min,"maximum":max}),
            Self::Filter => {
                json!({"type":"string","description":"Case-insensitive substring of the operation name."})
            }
            Self::Operation => json!({
                "type":"string","pattern":"^[A-Za-z_][A-Za-z0-9_]*$",
                "description":"Exact HwpDocument name returned by hop_list_operations for the requested mode."
            }),
            Self::Params => json!({
                "type":"object","additionalProperties":true,
                "description":"Use exact parameter names from hop_list_operations. For string parameters named json or ending in _json, pass a JSON object or string. Encode Uint8Array as base64."
            }),
            Self::Batch => json!({
                "type":"array","minItems":1,"maxItems":MAX_BATCH,"items":schema(CALL)
            }),
            Self::Format => json!({"type":"string","enum":["hwp","hwpx"]}),
            Self::Data => json!({
                "type":"string","contentEncoding":"base64","minLength":4,
                "maxLength":MAX_IMPORT_BYTES.div_ceil(3)*4,
                "description":"Standard base64 document bytes, at most 8 MiB decoded. No file path or data URL."
            }),
        }
    }

    fn error(&self, name: &str) -> &'static str {
        match self {
            Self::Integer { .. } if name == "limit" => "Operation list limit must be 1 to 100.",
            Self::Integer { .. } if name == "offset" => {
                "Expected a nonnegative 32-bit operation offset."
            }
            Self::Filter => "Operation filter must be a string.",
            Self::Operation => "Expected an operation name from hop_list_operations.",
            Self::Params => "Operation params must be an object.",
            Self::Batch => "Expected 1 to 32 batch operations.",
            Self::Format => "Document format must be hwp or hwpx.",
            Self::Data => "Invalid base64 document data.",
            Self::SavePath => "Expected an absolute path to a new .hwp or .hwpx file.",
            _ => INVALID,
        }
    }

    fn check(&self, name: &str, value: &mut Value) -> Result<(), &'static str> {
        let valid = match self {
            Self::Identifier => value.as_str().is_some_and(|s| !s.trim().is_empty()),
            Self::SavePath => value.as_str().is_some_and(valid_save_path),
            Self::Text => value.as_str().is_some_and(valid_text),
            Self::Integer { min, max, .. } => value
                .as_u64()
                .is_some_and(|n| (u64::from(*min)..=u64::from(*max)).contains(&n)),
            Self::Filter => value.is_string(),
            // The studio owns the static allowlist and validates each named parameter
            // against the pinned declaration before borrowing its document handle.
            Self::Operation => value.as_str().is_some_and(|s| {
                !s.is_empty()
                    && !s.as_bytes()[0].is_ascii_digit()
                    && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                    && !matches!(s, "constructor" | "__proto__" | "prototype")
            }),
            Self::Params => value.is_object(),
            Self::Batch => {
                let calls = value.as_array_mut().ok_or_else(|| self.error(name))?;
                if !(1..=MAX_BATCH).contains(&calls.len()) {
                    return Err(self.error(name));
                }
                for call in calls {
                    validate(
                        CALL,
                        call.as_object_mut()
                            .ok_or("Expected an operation object.")?,
                    )?;
                }
                true
            }
            Self::Format => matches!(value.as_str(), Some("hwp" | "hwpx")),
            Self::Data => return check_base64(value.as_str().ok_or_else(|| self.error(name))?),
        };
        valid.then_some(()).ok_or_else(|| self.error(name))
    }
}

// Only validate syntax here. The native save checks the destination at write time.
fn valid_save_path(value: &str) -> bool {
    let path = Path::new(value);
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    path.is_absolute()
        && !value.chars().any(char::is_control)
        && value.ends_with(name)
        && !(cfg!(windows) && name.contains(':'))
        && DocumentFormat::from_path(path).is_ok()
}

// Check the standard alphabet, padding and unused bits without allocating a
// second 8 MiB copy. Only the WebView decodes the document.
fn check_base64(data: &str) -> Result<(), &'static str> {
    const BAD: &str = "Invalid base64 document data.";
    let bytes = data.as_bytes();
    if bytes.is_empty() || !bytes.len().is_multiple_of(4) {
        return Err(BAD);
    }
    let padding = if data.ends_with("==") {
        2
    } else {
        usize::from(data.ends_with('='))
    };
    if bytes.len() / 4 * 3 - padding > MAX_IMPORT_BYTES {
        return Err("Document exceeds 8 MiB.");
    }
    let body = &bytes[..bytes.len() - padding];
    if !body
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
    {
        return Err(BAD);
    }
    if padding > 0 {
        let alphabet = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let tail = alphabet
            .iter()
            .position(|b| Some(b) == body.last())
            .ok_or(BAD)?;
        if tail & ((1 << (padding * 2)) - 1) != 0 {
            return Err(BAD);
        }
    }
    Ok(())
}

pub(super) fn valid_text(text: &str) -> bool {
    if !(1..=MAX_TEXT_BYTES).contains(&text.len()) {
        return false;
    }
    // Match the editor's split(/\r\n?|\n/), including a trailing empty line.
    let mut lines = 1;
    let mut previous_cr = false;
    for byte in text.bytes() {
        match byte {
            b'\n' if previous_cr => {}
            b'\r' | b'\n' => lines += 1,
            b'\t' => {}
            _ if byte.is_ascii_control() => return false,
            _ => {}
        }
        previous_cr = byte == b'\r';
    }
    lines <= MAX_LINES
}
