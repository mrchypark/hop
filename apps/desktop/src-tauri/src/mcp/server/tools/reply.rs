use std::io::{self, Write};

use rmcp::model::{CallToolResult, ContentBlock};
use serde_json::Value;

use crate::mcp::{MAX_RESULT_BYTES, TOO_LARGE};

struct Remaining(usize);

impl Write for Remaining {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0 = self
            .0
            .checked_sub(buf.len())
            .ok_or_else(|| io::Error::other(TOO_LARGE))?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn success(value: Value) -> Result<CallToolResult, String> {
    let mut remaining = Remaining(MAX_RESULT_BYTES);
    serde_json::to_writer(&mut remaining, &value).map_err(|_| TOO_LARGE)?;
    // rmcp's structured() duplicates the complete result as escaped JSON text.
    // Keep large exports in structuredContent only, not a second base64 copy.
    if MAX_RESULT_BYTES - remaining.0 > 1024 * 1024 {
        let mut result = CallToolResult::success(vec![ContentBlock::text(
            "Large result returned in structuredContent.",
        )]);
        result.structured_content = Some(value);
        Ok(result)
    } else {
        Ok(CallToolResult::structured(value))
    }
}

pub(super) fn tool_result(result: Result<Value, String>) -> CallToolResult {
    result
        .and_then(success)
        .unwrap_or_else(|message| CallToolResult::error(vec![ContentBlock::text(message)]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn enforces_serialized_utf8_size_without_duplicating_large_results() {
        let overhead = br#"{"result":""}"#.len();
        let data = "a".repeat(MAX_RESULT_BYTES - overhead - 3);
        let mut result = success(json!({"result":format!("{data}한")})).unwrap();
        assert!(result.structured_content.is_some());
        assert!(serde_json::to_vec(&result.content).unwrap().len() < 256);
        let mut value = result.structured_content.take().unwrap();
        value["result"] = Value::String(format!("{data}한x"));
        let error = tool_result(Ok(value));
        assert_eq!(error.is_error, Some(true));
        assert!(error.structured_content.is_none());
        assert_eq!(json!(error.content)[0]["text"], TOO_LARGE);
    }
}
