use super::*;
use serde_json::json;

#[test]
fn insertion_limits_match_editor_line_endings_and_utf8_bytes() {
    assert!(valid_text(&("한".repeat(5461) + "!")));
    assert!(!valid_text(&"한".repeat(5462)));
    assert!(valid_text("tab\t한글"));
    for line_break in ["\r", "\n", "\r\n"] {
        assert!(valid_text(&line_break.repeat(99)));
        assert!(!valid_text(&line_break.repeat(100)));
    }
    for invalid in ["", "a\0b", "\x07", "\x0b", "\x0c", "\x1f", "\x7f"] {
        assert!(!valid_text(invalid));
    }
}

#[test]
fn only_window_label_is_accepted_for_new_document() {
    let new = Command::find("hop_new_document").unwrap();
    let mut args = JsonObject::new();
    assert!(new.validate(args.clone()).is_err());
    args.insert("windowLabel".into(), json!("main"));
    assert_eq!(
        new.validate(args.clone()),
        Ok(json!({"windowLabel":"main"}))
    );
    args.insert("documentId".into(), json!("doc"));
    assert!(new.validate(args).is_err());
}

#[test]
fn read_bounds_and_defaults_match_discovery() {
    let read = Command::find("hop_read_text").unwrap();
    let schema = read.tool().input_schema;
    let mut args = JsonObject::from_iter([
        ("windowLabel".into(), json!("main")),
        ("documentId".into(), json!("doc")),
    ]);
    let defaults = read.validate(args.clone()).unwrap();
    for field in ["section", "startParagraph", "paragraphCount"] {
        assert_eq!(defaults[field], schema["properties"][field]["default"]);
    }
    for count in [json!(0), json!(101), json!(1.5), Value::Null] {
        args.insert("paragraphCount".into(), count);
        assert!(read.validate(args.clone()).is_err());
    }
    for count in [1, 100] {
        args.insert("paragraphCount".into(), json!(count));
        assert!(read.validate(args.clone()).is_ok());
    }
}

fn validate_args(tool: &str, args: Value) -> Result<Value, &'static str> {
    let Value::Object(args) = args else {
        panic!("expected test object")
    };
    Command::find(tool).unwrap().validate(args)
}

#[test]
fn list_accepts_home_and_checks_paging_bounds() {
    let list = "hop_list_operations";
    let defaults = validate_args(list, json!({"windowLabel":"main"})).unwrap();
    assert_eq!(
        defaults,
        json!({"windowLabel":"main","filter":"","offset":0,"limit":40})
    );
    for limit in [1, 100] {
        let args = json!({"windowLabel":"main","filter":"TeXt","offset":50,"limit":limit});
        assert_eq!(validate_args(list, args.clone()).unwrap(), args);
    }
    for mut args in [
        json!({"filter":null}),
        json!({"documentId":"doc"}),
        json!({"limit":0}),
        json!({"limit":101}),
        json!({"offset":-1}),
        json!({"offset":0.5}),
        json!({"offset":4294967296_u64}),
        json!({"limit":"40"}),
    ] {
        args["windowLabel"] = json!("main");
        assert!(validate_args(list, args).is_err());
    }
}

#[test]
fn operation_envelopes_reject_undeclared_targets_and_nonobjects() {
    for tool in ["hop_query", "hop_edit"] {
        for args in [
            json!({"windowLabel":"main","operation":"getSectionCount"}),
            json!({"documentId":"doc","operation":"getSectionCount"}),
            json!({"windowLabel":"main","documentId":" ","operation":"getSectionCount"}),
        ] {
            assert!(validate_args(tool, args).is_err());
        }
        for mut args in [
            json!({}),
            json!({"operation":""}),
            json!({"operation":"foo.bar()"}),
            json!({"operation":"__proto__"}),
            json!({"operation":"constructor"}),
            json!({"operation":"getSectionCount","params":[]}),
            json!({"operation":"getSectionCount","params":null}),
            json!({"operation":"getSectionCount","path":"private"}),
        ] {
            args["windowLabel"] = json!("main");
            args["documentId"] = json!("doc");
            assert!(validate_args(tool, args).is_err());
        }
    }
}

#[test]
fn batch_validates_every_entry_and_inserts_default_params() {
    let validate_batch = |operations: Value| {
        validate_args(
            "hop_batch",
            json!({"windowLabel":"main","documentId":"doc","operations":operations}),
        )
    };
    let op = json!({"operation":"ensureDefaultNumbering"});
    for count in [1, 32] {
        let result = validate_batch(Value::Array(vec![op.clone(); count])).unwrap();
        assert_eq!(result["operations"][count - 1]["params"], json!({}));
    }
    for invalid in [
        Value::Null,
        json!([]),
        Value::Array(vec![op.clone(); 33]),
        json!([op, null]),
        json!([op, {"operation":"ensureDefaultNumbering","windowLabel":"other"}]),
        json!([op, {"operation":"ensureDefaultNumbering","documentId":"other"}]),
        json!([op, {"operation":"ensureDefaultNumbering","params":false}]),
        json!([op, {"operations":[op]}]),
    ] {
        assert!(validate_batch(invalid).is_err());
    }
}

#[test]
fn import_requires_only_format_and_canonical_base64_bytes_on_home() {
    let import = "hop_import_document";
    for format in ["hwp", "hwpx"] {
        for data in ["AA==", "+/8=", "AQID"] {
            let args = json!({"windowLabel":"main","format":format,"data":data});
            assert_eq!(validate_args(import, args.clone()).unwrap(), args);
        }
    }
    for data in [
        "", "A", "A===", "AA=A", "=Q==", "AA==AAAA", "AB==", "AAB=", "_-8=", "A A=", "파일",
        "file.hwp",
    ] {
        assert!(validate_args(
            import,
            json!({"windowLabel":"main","format":"hwp","data":data})
        )
        .is_err());
    }
    for mut args in [
        json!({"format":"pdf","data":"AA=="}),
        json!({"format":"hwp","data":123}),
        json!({"format":"hwp","data":"AA==","path":"private"}),
        json!({"format":"hwp","data":"AA==","password":"private"}),
        json!({"format":"hwp","data":"AA==","documentId":"doc"}),
    ] {
        args["windowLabel"] = json!("main");
        assert!(validate_args(import, args).is_err());
    }
}
