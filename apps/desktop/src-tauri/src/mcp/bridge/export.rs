use super::Reply;
use crate::mcp::{MAX_RESULT_BYTES, TOO_LARGE};
use base64::{engine::general_purpose::STANDARD, Engine};
use hop_rhwp_adapter::repair_export_lines;
use serde_json::Value;
use tokio::sync::Semaphore;

const INVALID: &str = "Invalid document export response.";
const FAILED: &str = "Document export repair failed.";

pub(super) struct Export {
    format: &'static str,
    password: Option<String>,
    reported: bool,
}

impl Export {
    // Bind the output contract to this request, never to the document's input
    // format, response fields or a password from a previous export.
    pub(super) fn from_request(tool: &str, args: &Value) -> Result<Option<Self>, String> {
        if tool != "hop_query" {
            return Ok(None);
        }
        let operation = args["operation"].as_str().unwrap_or_default();
        let format = match operation {
            "exportHwp"
            | "exportHwpWithReport"
            | "exportHwpWithPassword"
            | "exportHwpWithPasswordAndReport" => "hwp",
            "exportHwpx"
            | "exportHwpxWithReport"
            | "exportHwpxWithPassword"
            | "exportHwpxWithPasswordAndReport" => "hwpx",
            _ => return Ok(None),
        };
        let password = if operation.contains("WithPassword") {
            let value = args["params"]["password"]
                .as_str()
                .filter(|s| (1..=1024).contains(&s.len()))
                .ok_or("Expected an export password of 1 to 1024 UTF-8 bytes.")?;
            Some(value.to_owned())
        } else {
            None
        };
        Ok(Some(Self {
            format,
            password,
            reported: operation.ends_with("Report"),
        }))
    }

    pub(super) async fn repair(self, reply: Value) -> Reply {
        // Keep CPU-heavy parsing off the HTTP executor. Hold the permit in the
        // worker even if a timed-out client stops waiting for the result.
        static WORKERS: Semaphore = Semaphore::const_new(2);
        let permit = WORKERS.acquire().await.map_err(|_| FAILED)?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            self.repair_bytes(reply)
        })
        .await
        .map_err(|_| FAILED)?
    }

    fn repair_bytes(&self, mut reply: Value) -> Reply {
        let result = reply.get_mut("result").ok_or(INVALID)?;
        let field = if self.reported {
            let bytes = result.get_mut("bytes").ok_or(INVALID)?;
            // A content-loss report may explicitly withhold the artifact.
            if bytes.is_null() {
                return Ok(reply);
            }
            bytes
        } else {
            result
        };
        let encoded = field.as_str().filter(|s| !s.is_empty()).ok_or(INVALID)?;
        if encoded.len() >= MAX_RESULT_BYTES {
            return Err(TOO_LARGE.into());
        }
        let bytes = STANDARD.decode(encoded).map_err(|_| INVALID)?;
        if let Some(output) = repair_export_lines(&bytes, self.format, self.password.as_deref())? {
            // The final reply check also accounts for metadata and contentLoss.
            if output.len().div_ceil(3) >= MAX_RESULT_BYTES / 4 {
                return Err(TOO_LARGE.into());
            }
            *field = Value::String(STANDARD.encode(output));
        }
        Ok(reply)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn request(operation: &str) -> Export {
        Export::from_request("hop_query", &json!({"operation": operation}))
            .unwrap()
            .unwrap()
    }

    #[test]
    fn only_explicit_binary_export_queries_are_repaired() {
        for (tool, operation) in [
            ("hop_edit", "exportHwp"),
            ("hop_batch", "exportHwpx"),
            ("hop_query", "exportHwpVerify"),
            ("hop_query", "exportHwpxWithPasswordAndReportExtra"),
            ("hop_query", "exportHml"),
            ("hop_query", "getValidationWarnings"),
        ] {
            let args = json!({"operation": operation});
            assert!(Export::from_request(tool, &args).unwrap().is_none());
        }
    }

    #[test]
    fn rejects_missing_empty_or_oversize_passwords_without_echoing_them() {
        for password in [Value::Null, json!(""), json!("한".repeat(342))] {
            let args = json!({"operation":"exportHwpxWithPassword","params":{"password":password}});
            let error = Export::from_request("hop_query", &args).err().unwrap();
            assert_eq!(
                error,
                "Expected an export password of 1 to 1024 UTF-8 bytes."
            );
        }
    }

    #[test]
    fn clean_export_returns_the_original_encoded_bytes() {
        let mut doc = hop_rhwp_adapter::DocumentCore::new_empty();
        doc.create_blank_document_native().unwrap();
        let encoded = STANDARD.encode(doc.export_hwp_native().unwrap());
        let reply = json!({"result":encoded,"documentId":"doc","dirty":true});
        let actual = request("exportHwp").repair_bytes(reply.clone()).unwrap();
        assert!(actual == reply);
    }

    #[test]
    fn preserves_withheld_artifacts_and_rejects_invalid_or_oversized_binary_fields() {
        let report = request("exportHwpWithReport");
        let withheld = json!({"result":{"bytes":null,"contentLoss":{"lost":1}}});
        assert_eq!(report.repair_bytes(withheld.clone()).unwrap(), withheld);
        for invalid in [
            json!({"result":"unexpected"}),
            json!({"result":{"bytes":"invalid!"}}),
            json!({"result":{"bytes":""}}),
            json!({"result":{"contentLoss":[]}}),
        ] {
            assert_eq!(report.repair_bytes(invalid).unwrap_err(), INVALID);
        }
        let plain = request("exportHwpx");
        assert_eq!(plain.repair_bytes(withheld).unwrap_err(), INVALID);
        let mut large = json!({});
        large["result"] = Value::String("A".repeat(MAX_RESULT_BYTES));
        assert_eq!(plain.repair_bytes(large).unwrap_err(), TOO_LARGE);
    }
}
