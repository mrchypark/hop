use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use hop_rhwp_adapter::{split_paragraph_for_editing, DocumentCore};
use std::sync::Arc;

fn ready_editor() -> PendingRequests {
    let pending = PendingRequests::default();
    pending
        .connect("main", Channel::new(|_| panic!("unexpected delivery")))
        .unwrap();
    pending
}

fn bookmarked_export(hwpx: bool, password: Option<&str>) -> Vec<u8> {
    let mut doc = DocumentCore::new_empty();
    doc.create_blank_document_native().unwrap();
    doc.insert_text_native(0, 0, 0, "제목").unwrap();
    split_paragraph_for_editing(&mut doc, 0, 0, 2).unwrap();
    doc.insert_text_native(0, 1, 0, "본문").unwrap();
    doc.add_bookmark_native(0, 1, 0, "시작").unwrap();
    match (hwpx, password) {
        (true, Some(p)) => doc.export_hwpx_native_with_password(p.as_bytes()),
        (true, None) => doc.export_hwpx_native(),
        (false, Some(p)) => doc.export_hwp_with_adapter_with_password(p.as_bytes()),
        (false, None) => doc.export_hwp_native(),
    }
    .unwrap()
}

async fn query_export(operation: &str, password: Option<&str>, result: Value) -> Value {
    let pending = Arc::new(PendingRequests::default());
    let weak = Arc::downgrade(&pending);
    pending
        .connect(
            "main",
            Channel::new(move |body| {
                let payload: Value = body.deserialize().unwrap();
                let id = serde_json::from_value(payload["requestId"].clone()).unwrap();
                let reply = json!({"dirty":true, "documentId":"doc", "result":result});
                weak.upgrade()
                    .unwrap()
                    .complete("main", id, Some(reply), None)
                    .unwrap();
                Ok(())
            }),
        )
        .unwrap();
    let mut args =
        json!({"windowLabel":"main","documentId":"doc","operation":operation,"params":{}});
    if let Some(password) = password {
        args["params"]["password"] = password.into();
    }
    let mut response = request_editor(&pending, "hop_query", args).await.unwrap();
    assert_eq!(response["dirty"], true);
    assert_eq!(response["documentId"], "doc");
    response["result"].take()
}

#[tokio::test]
async fn reopens_all_eight_export_replies_and_preserves_reports_and_protection() {
    for (prefix, hwpx) in [("exportHwp", false), ("exportHwpx", true)] {
        for protected in [false, true] {
            let key = Uuid::new_v4().to_string();
            let password = protected.then_some(key.as_str());
            let bytes = bookmarked_export(hwpx, password);
            let encoded = STANDARD.encode(&bytes);
            let (plain, reported) = if protected {
                ("WithPassword", "WithPasswordAndReport")
            } else {
                ("", "WithReport")
            };
            let loss = json!({"unchanged":[1,2]});
            let report = json!({"bytes":encoded, "contentLoss":loss});
            let data = query_export(&format!("{prefix}{plain}"), password, encoded.into()).await;
            let result = query_export(&format!("{prefix}{reported}"), password, report).await;
            assert_eq!(result["contentLoss"], loss);
            for field in [&data, &result["bytes"]] {
                let output = STANDARD.decode(field.as_str().unwrap()).unwrap();
                let reopened = if let Some(password) = password {
                    assert!(DocumentCore::from_bytes(&output).is_err());
                    DocumentCore::from_bytes_with_password(&output, password.as_bytes()).unwrap()
                } else {
                    assert!(!DocumentCore::from_bytes(&bytes)
                        .unwrap()
                        .validation_report()
                        .is_empty());
                    DocumentCore::from_bytes(&output).unwrap()
                };
                assert!(
                    reopened.validation_report().is_empty(),
                    "{prefix} protected={protected}"
                );
                assert_eq!(reopened.document().sections[0].paragraphs[1].text, "본문");
                assert!(reopened.get_bookmarks_native().unwrap().contains("시작"));
            }
        }
    }
}

#[test]
fn only_registered_editors_are_listed_until_close() {
    let pending = PendingRequests::default();
    assert_eq!(pending.windows().unwrap(), json!({"windows":[]}));
    assert!(pending.connect("other", Channel::new(|_| Ok(()))).is_err());
    pending.connect("main", Channel::new(|_| Ok(()))).unwrap();
    assert_eq!(
        pending.windows().unwrap(),
        json!({"windows":[{"windowLabel":"main"}]})
    );
    pending.window_closed("main");
    assert_eq!(pending.windows().unwrap(), json!({"windows":[]}));
    assert!(pending.register("main", REQUEST_TIMEOUT).is_err());
}

#[test]
fn lists_only_editor_labels_in_stable_order() {
    let editor = crate::windows::new_editor_window_label();
    let labels = [
        editor.clone(),
        "main/settings".into(),
        "main".into(),
        "main*".into(),
        "other".into(),
    ];
    assert_eq!(
        list_windows(labels.into_iter()),
        json!({"windows": [{"windowLabel": "main"}, {"windowLabel": editor}]})
    );
}

#[tokio::test]
async fn new_document_uses_the_named_editor_and_returns_its_response() {
    let pending = Arc::new(ready_editor());
    let weak = Arc::downgrade(&pending);
    let editor = crate::windows::new_editor_window_label();
    let args = json!({"windowLabel": editor});
    let metadata = json!({"documentId": "new", "dirty": false});
    let label = editor.clone();
    let response = metadata.clone();
    pending
        .connect(
            &editor,
            Channel::new(move |body| {
                let payload: Value = body.deserialize().unwrap();
                assert_eq!(payload["tool"], "hop_new_document");
                assert_eq!(payload["arguments"]["windowLabel"], label);
                let id = serde_json::from_value(payload["requestId"].clone()).unwrap();
                weak.upgrade()
                    .unwrap()
                    .complete(&label, id, Some(response.clone()), None)
                    .unwrap();
                Ok(())
            }),
        )
        .unwrap();
    let reply = request_editor(&pending, "hop_new_document", args).await;
    assert_eq!(reply, Ok(metadata));
}

#[tokio::test]
async fn no_fallback_for_a_stale_window_and_no_events_for_invalid_targets_or_tools() {
    let pending = ready_editor();
    let stale = crate::windows::new_editor_window_label();
    let args = json!({"windowLabel": stale});
    let reply = request_editor(&pending, "hop_get_document", args).await;
    assert_eq!(reply, Err(WINDOW_UNAVAILABLE.into()));
    assert!(pending.0.lock().unwrap().requests.is_empty());

    for (tool, args) in [
        ("hop_get_document", json!({})),
        ("hop_get_document", json!({"windowLabel": "*"})),
        ("hop_open_file", json!({"windowLabel": "main"})),
    ] {
        let reply = request_editor(&pending, tool, args).await;
        assert!(reply.is_err());
    }
}

#[test]
fn payload_keeps_camel_case_arguments_and_unix_millisecond_deadline() {
    let pending = ready_editor();
    let before = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    let request = pending.register("main", REQUEST_TIMEOUT).unwrap();
    let after = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    let args = json!({"windowLabel": "main", "documentId": "d", "text": "한글"});
    let payload = request.payload("hop_insert_text", args.clone());
    let expires_at = payload["expiresAt"].as_u64().unwrap() as u128;
    assert!(expires_at >= (before + REQUEST_TIMEOUT).as_millis());
    assert!(expires_at <= (after + REQUEST_TIMEOUT).as_millis());
    assert_eq!(
        payload,
        json!({
            "requestId": request.id.to_string(),
            "tool": "hop_insert_text",
            "arguments": args,
            "expiresAt": expires_at
        })
    );
}

#[tokio::test]
async fn only_the_addressed_window_can_reply_and_only_once() {
    let pending = ready_editor();
    let request = pending.register("main", REQUEST_TIMEOUT).unwrap();
    let id = request.id;
    let response = json!({"documentId": "doc"});
    assert!(pending.is_active("main", id));
    assert!(!pending.is_active("other", id));
    assert!(!pending.is_active("main", Uuid::new_v4()));
    assert!(pending
        .complete("other", id, Some(response.clone()), None)
        .is_err());
    assert!(pending
        .complete("main", Uuid::new_v4(), Some(response.clone()), None)
        .is_err());
    pending
        .complete("main", id, Some(response.clone()), None)
        .unwrap();
    assert!(pending
        .complete("main", id, None, Some("late".into()))
        .is_err());
    assert!(!pending.is_active("main", id));
    assert_eq!(request.wait().await, Ok(response));
}

#[tokio::test]
async fn closing_a_window_cancels_only_its_own_requests() {
    let pending = ready_editor();
    let first = pending.register("main", REQUEST_TIMEOUT).unwrap();
    let other = crate::windows::new_editor_window_label();
    pending.connect(&other, Channel::new(|_| Ok(()))).unwrap();
    let second = pending.register(&other, REQUEST_TIMEOUT).unwrap();
    pending.window_closed("main");
    assert!(pending
        .complete("main", first.id, Some(json!({})), None)
        .is_err());
    assert_eq!(first.wait().await, Err(WINDOW_UNAVAILABLE.into()));
    pending
        .complete(&other, second.id, None, Some("No document.".into()))
        .unwrap();
    assert_eq!(second.wait().await, Err("No document.".into()));
}

#[tokio::test]
async fn expired_requests_do_not_accept_late_replies_or_leak_slots() {
    let pending = ready_editor();
    let request = pending.register("main", Duration::ZERO).unwrap();
    assert!(!pending.is_active("main", request.id));
    let id = request.id;
    assert!(pending.complete("main", id, Some(json!({})), None).is_err());
    assert_eq!(request.wait().await, Err(EXPIRED.into()));
    assert!(pending.0.lock().unwrap().requests.is_empty());
    assert!(pending.complete("main", id, Some(json!({})), None).is_err());
}

#[test]
fn dropping_waiters_frees_capacity_on_cancellation_or_emit_failure() {
    let pending = ready_editor();
    let requests: Vec<_> = (0..MAX_PENDING)
        .map(|_| pending.register("main", REQUEST_TIMEOUT).unwrap())
        .collect();
    assert!(pending.register("main", REQUEST_TIMEOUT).is_err());
    drop(requests);
    assert!(pending.0.lock().unwrap().requests.is_empty());
    assert!(pending.register("main", REQUEST_TIMEOUT).is_ok());
}

#[tokio::test]
async fn malformed_or_ambiguous_replies_fail_without_echoing_contents() {
    let pending = ready_editor();
    for (result, error) in [
        (None, None),
        (Some(json!("unexpected")), None),
        (Some(json!({})), Some("unexpected".into())),
        (None, Some("unexpected\nline".into())),
        (None, Some("x".repeat(257))),
    ] {
        let request = pending.register("main", REQUEST_TIMEOUT).unwrap();
        pending.complete("main", request.id, result, error).unwrap();
        assert_eq!(request.wait().await, Err("Invalid editor response.".into()));
    }
}
