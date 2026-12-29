use super::*;

fn destination(name: &str) -> String {
    let root = if cfg!(windows) { "C:/qa" } else { "/qa" };
    format!("{root}/{name}")
}

#[tokio::test]
async fn discovery_marks_file_writes_and_requires_explicit_targets() {
    let result = rpc(&test_router(), "tools/list", json!({})).await;
    let tools = result["tools"].as_array().unwrap();
    for name in ["hop_save", "hop_save_as"] {
        let tool = tools.iter().find(|tool| tool["name"] == name).unwrap();
        let hints = &tool["annotations"];
        assert_eq!(hints["readOnlyHint"], false);
        assert_eq!(hints["openWorldHint"], true);
        assert_eq!(hints["destructiveHint"], name == "hop_save");
        let schema = &tool["inputSchema"];
        assert_eq!(schema["additionalProperties"], false);
        let mut required = vec!["windowLabel", "documentId"];
        if name == "hop_save_as" {
            required.push("path");
            assert_eq!(schema["properties"]["path"]["type"], "string");
        }
        assert_eq!(schema["required"], json!(required));
        assert_eq!(
            schema["properties"].as_object().unwrap().len(),
            required.len()
        );
    }
}

#[tokio::test]
async fn saves_route_to_the_named_editor_and_return_only_its_metadata() {
    for (name, format) in [
        ("hop_save", "hwp"),
        ("hop_save_as", "hwp"),
        ("hop_save_as", "hwpx"),
    ] {
        let mut args = json!({"windowLabel":"main","documentId":"doc"});
        if name == "hop_save_as" {
            args["path"] = json!(destination(&format!("private 문서.{format}")));
        }
        let expected = args.clone();
        let app = studio_router(move |payload| {
            assert_eq!(payload["tool"], name);
            assert_eq!(payload["arguments"], expected);
            json!({"documentId":"doc","dirty":false,"format":format})
        });
        let response = call(&app, name, args).await;
        assert_eq!(
            response["structuredContent"],
            json!({"documentId":"doc","dirty":false,"format":format})
        );
        assert!(!response.to_string().contains("private"));
    }
}

#[tokio::test]
async fn malformed_saves_never_dispatch_or_echo_arguments() {
    let app = router(
        DEFAULT_PORT,
        tools::Editor(|_: &'static str, _: Value| async { panic!("invalid save dispatched") }),
    );
    let save = json!({"windowLabel":"main","documentId":"doc"});
    let mut save_as = save.clone();
    save_as["path"] = json!(destination("private.hwp"));
    let mut invalid = vec![("hop_save", save_as.clone()), ("hop_save_as", save.clone())];
    for (name, mut args) in [("hop_save", save), ("hop_save_as", save_as.clone())] {
        for field in ["windowLabel", "documentId"] {
            let mut missing = args.clone();
            missing.as_object_mut().unwrap().remove(field);
            invalid.push((name, missing));
        }
        args["overwrite"] = json!(true);
        invalid.push((name, args));
    }
    for path in [
        Value::Null,
        json!(42),
        json!(""),
        json!("private.hwp"),
        json!("file:///private.hwpx"),
        json!(destination("private.pdf")),
        json!(destination("private.hwp/")),
        json!(destination(".hwp")),
        json!(destination("private\0.hwpx")),
    ] {
        save_as["path"] = path;
        invalid.push(("hop_save_as", save_as.clone()));
    }
    for (name, args) in invalid {
        let response = call(&app, name, args).await;
        assert_eq!(response["isError"], true);
        assert!(!response.to_string().contains("private"));
    }
}
