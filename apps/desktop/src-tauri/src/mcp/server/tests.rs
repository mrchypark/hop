mod lifecycle;
mod save;

use super::*;
use axum::{
    body::{to_bytes, Body},
    http::Request as HttpRequest,
};
use serde_json::{json, Value};
use tower::ServiceExt;

fn test_router() -> Router {
    let editor = tools::Editor(|name: &'static str, args: Value| async move {
        Ok(json!({"name":name, "arguments":args}))
    });
    router(DEFAULT_PORT, editor)
}

fn post(body: impl Into<Body>) -> Request {
    HttpRequest::post("/mcp")
        .header(header::HOST, format!("127.0.0.1:{DEFAULT_PORT}"))
        .header(header::ACCEPT, "application/json, text/event-stream")
        .header(header::CONTENT_TYPE, "application/json")
        .header("MCP-Protocol-Version", "2025-06-18")
        .body(body.into())
        .unwrap()
}

async fn rpc(app: &Router, method: &str, params: Value) -> Value {
    let message = json!({"jsonrpc":"2.0", "id":1, "method":method, "params":params});
    let response = app
        .clone()
        .oneshot(post(message.to_string()))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), MAX_BODY_BYTES)
        .await
        .unwrap();
    let value: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(value["id"], 1);
    assert!(value.get("error").is_none(), "{value}");
    value["result"].clone()
}

#[tokio::test]
async fn tokenless_streamable_http_exposes_only_editor_tools() {
    let app = test_router();
    let init = rpc(&app, "initialize", json!({
        "protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"1"}
    })).await;
    assert_eq!(init["protocolVersion"], "2025-06-18");
    assert!(init["capabilities"]["tools"].is_object());
    let tools = rpc(&app, "tools/list", json!({})).await;
    assert_eq!(tools["tools"].as_array().unwrap().len(), 14);
    let args = json!({"windowLabel":"main","documentId":"doc"});
    let read = rpc(
        &app,
        "tools/call",
        json!({"name":"hop_read_text","arguments":args}),
    )
    .await;
    assert_eq!(read["structuredContent"]["name"], "hop_read_text");
    assert_eq!(read["structuredContent"]["arguments"]["paragraphCount"], 20);
    for bad in [
        json!({"text":"missing IDs"}),
        json!({"windowLabel":"main","documentId":"doc","text":"a","path":"file"}),
        json!({"windowLabel":"main","documentId":"doc","text":"한".repeat(5462)}),
    ] {
        let response = rpc(
            &app,
            "tools/call",
            json!({"name":"hop_insert_text","arguments":bad}),
        )
        .await;
        assert_eq!(response["isError"], true);
    }
}

#[tokio::test]
async fn rejects_browser_requests_and_foreign_hosts() {
    let app = test_router();
    for (name, value) in [
        ("host", "untrusted.invalid"),
        ("origin", "null"),
        ("origin", "https://untrusted.invalid"),
        ("sec-fetch-site", "same-origin"),
    ] {
        let mut request = post("{}");
        request.headers_mut().insert(name, value.parse().unwrap());
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }
}

#[tokio::test]
async fn rejects_oversized_body_before_parsing() {
    let request = post(vec![b' '; MAX_BODY_BYTES + 1]);
    let response = test_router().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
}

async fn call(app: &Router, name: &str, arguments: Value) -> Value {
    rpc(
        app,
        "tools/call",
        json!({"name":name,"arguments":arguments}),
    )
    .await
}

#[tokio::test]
async fn discovery_describes_editor_only_operation_contracts() {
    let result = rpc(&test_router(), "tools/list", json!({})).await;
    let tools = result["tools"].as_array().unwrap();
    let find = |name: &str| tools.iter().find(|tool| tool["name"] == name).unwrap();
    for name in [
        "hop_list_operations",
        "hop_query",
        "hop_edit",
        "hop_batch",
        "hop_import_document",
    ] {
        let tool = find(name);
        assert_eq!(
            tool["annotations"]["readOnlyHint"],
            matches!(name, "hop_list_operations" | "hop_query")
        );
        assert_eq!(tool["inputSchema"]["additionalProperties"], false);
    }
    let list = &find("hop_list_operations")["inputSchema"];
    assert_eq!(list["required"], json!(["windowLabel"]));
    assert_eq!(list["properties"]["limit"]["default"], 40);
    assert_eq!(list["properties"]["limit"]["maximum"], 100);
    let batch = &find("hop_batch")["inputSchema"]["properties"]["operations"];
    assert_eq!(batch["minItems"], 1);
    assert_eq!(batch["maxItems"], 32);
    assert_eq!(batch["items"]["required"], json!(["operation"]));
    assert_eq!(batch["items"]["additionalProperties"], false);
    assert_eq!(batch["items"]["properties"]["params"]["default"], json!({}));
    let import = &find("hop_import_document")["inputSchema"];
    assert_eq!(import["required"], json!(["windowLabel", "format", "data"]));
    assert_eq!(
        import["properties"]["format"]["enum"],
        json!(["hwp", "hwpx"])
    );
    assert_eq!(import["properties"]["data"]["contentEncoding"], "base64");
}

fn studio_router(respond: impl Fn(Value) -> Value + Send + Sync + 'static) -> Router {
    use std::sync::Arc;
    use tauri::ipc::Channel;

    let pending = Arc::new(bridge::PendingRequests::default());
    let weak = Arc::downgrade(&pending);
    pending
        .connect(
            "main",
            Channel::new(move |body| {
                let payload: Value = body.deserialize().unwrap();
                let id = serde_json::from_value(payload["requestId"].clone()).unwrap();
                assert!(payload["expiresAt"].is_u64());
                let response = respond(payload);
                weak.upgrade()
                    .unwrap()
                    .complete("main", id, Some(response), None)
                    .unwrap();
                Ok(())
            }),
        )
        .unwrap();
    router(
        DEFAULT_PORT,
        tools::Editor(move |name: &'static str, args| {
            let pending = Arc::clone(&pending);
            async move { bridge::request_editor(&pending, name, args).await }
        }),
    )
}

#[tokio::test]
async fn operations_and_import_use_the_registered_studio_channel() {
    let app = studio_router(|payload| json!({"name":payload["tool"],"args":payload["arguments"]}));
    let main = json!({"windowLabel":"main"});
    let list = call(&app, "hop_list_operations", main).await;
    assert_eq!(
        list["structuredContent"]["args"],
        json!({"windowLabel":"main","filter":"","offset":0,"limit":40})
    );
    let import = json!({"windowLabel":"main","format":"hwpx","data":"UEsDBA=="});
    let query = json!({"windowLabel":"main","documentId":"doc","operation":"getSectionCount"});
    let edit = json!({"windowLabel":"main","documentId":"doc","operation":"applyCharFormat",
        "params":{"sec_idx":0,"para_idx":0,"start_offset":0,"end_offset":1,"props_json":{"bold":true}}});
    let batch = json!({"windowLabel":"main","documentId":"doc","operations":[
        {"operation":"ensureDefaultNumbering"},
        {"operation":"insertPictureEx","params":{"options_json":{},"image_data":"AQID"}}
    ]});
    for (name, mut args) in [
        ("hop_import_document", import),
        ("hop_query", query),
        ("hop_edit", edit),
        ("hop_batch", batch),
    ] {
        let reply = call(&app, name, args.clone()).await;
        if name == "hop_query" {
            args["params"] = json!({});
        }
        if name == "hop_batch" {
            args["operations"][0]["params"] = json!({});
        }
        assert_eq!(reply["structuredContent"], json!({"name":name,"args":args}));
    }
}

#[tokio::test]
async fn invalid_operations_and_imports_never_dispatch_or_echo_private_arguments() {
    let app = router(
        DEFAULT_PORT,
        tools::Editor(|_: &'static str, _: Value| async { panic!("invalid request dispatched") }),
    );
    for (tool, mut args) in [
        (
            "hop_query",
            json!({"documentId":"doc","operation":"private.value()"}),
        ),
        (
            "hop_edit",
            json!({"documentId":"doc","operation":"addBookmark","params":"private"}),
        ),
        ("hop_list_operations", json!({"limit":101})),
        ("hop_batch", json!({"documentId":"doc","operations":[]})),
        (
            "hop_import_document",
            json!({"format":"hwp","data":"private.hwp"}),
        ),
        (
            "hop_import_document",
            json!({"format":"hwp","data":"AA==","path":"private"}),
        ),
    ] {
        args["windowLabel"] = json!("main");
        let response = call(&app, tool, args).await;
        assert_eq!(response["isError"], true);
        assert!(!response.to_string().contains("private"));
    }
}

#[tokio::test]
async fn accepts_full_import_at_http_limit_but_not_one_more_decoded_byte() {
    let app = router(
        DEFAULT_PORT,
        tools::Editor(|name: &'static str, _: Value| async move {
            assert_eq!(name, "hop_import_document");
            Ok(json!({"documentId":"imported"}))
        }),
    );
    let encoded_bytes = (8_usize * 1024 * 1024).div_ceil(3) * 4;
    let mut message = String::from(
        r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"hop_import_document","arguments":{"windowLabel":"main","format":"hwp","data":""#,
    );
    message.extend(std::iter::repeat_n('A', encoded_bytes - 1));
    let padding = message.len();
    message.push_str(r#"="}}}"#);
    message.extend(std::iter::repeat_n(' ', 12 * 1024 * 1024 - message.len()));
    for valid in [true, false] {
        if !valid {
            message.replace_range(padding..=padding, "A");
        }
        let response = app.clone().oneshot(post(message.clone())).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = to_bytes(response.into_body(), 4096).await.unwrap();
        let value: Value = serde_json::from_slice(&bytes).unwrap();
        if valid {
            assert_eq!(
                value["result"]["structuredContent"]["documentId"],
                "imported"
            );
        } else {
            assert_eq!(value["result"]["isError"], true);
            assert_eq!(
                value["result"]["content"][0]["text"],
                "Document exceeds 8 MiB."
            );
        }
    }
}
