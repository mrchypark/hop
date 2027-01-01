use super::*;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::Duration;

fn start(port: u16) -> Server {
    let (server, activate) = Server::bind(port, bridge::PendingRequests::default()).unwrap();
    activate.send(()).unwrap();
    server
}

#[test]
fn stopping_closes_accepted_sockets_and_allows_immediate_rebind() {
    let port = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let server = start(port);
    let address = (Ipv4Addr::LOCALHOST, port);
    let mut stream = TcpStream::connect(address).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    // Get a response to prove the socket has been accepted, then leave an
    // incomplete request body on the same connection.
    write!(stream, "GET /mcp HTTP/1.1\r\nHost: invalid\r\n\r\n").unwrap();
    let mut reader = BufReader::new(stream);
    let mut header = String::new();
    while !header.ends_with("\r\n\r\n") {
        assert!(reader.read_line(&mut header).unwrap() > 0);
    }
    assert!(header.starts_with("HTTP/1.1 403"));
    write!(reader.get_mut(), "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 100\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\n\r\n{{").unwrap();

    drop(server);
    assert!(TcpStream::connect(address).is_err());
    let restarted = start(port);
    assert!(TcpStream::connect(address).is_ok());
    match reader.read(&mut [0; 1]) {
        Ok(0) => {}
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::ConnectionReset | io::ErrorKind::ConnectionAborted
            ) => {}
        other => panic!("stale connection did not close: {other:?}"),
    }
    drop(restarted);
}

#[tokio::test]
async fn activations_share_existing_and_future_editor_channels() {
    use tauri::ipc::Channel;
    let editors = bridge::PendingRequests::default();
    let connect = |label| {
        editors
            .connect(label, Channel::new(|_| panic!("unexpected dispatch")))
            .unwrap()
    };
    let windows = |app| async move {
        call(&app, "hop_list_windows", json!({})).await["structuredContent"]["windows"].clone()
    };
    connect("main");
    let first = editor_router(editors.clone(), DEFAULT_PORT);
    assert_eq!(
        windows(first.clone()).await,
        json!([{"windowLabel":"main"}])
    );
    let second_window = "main11111111111111111111111111111111";
    connect(second_window);
    let expected = json!([{"windowLabel":"main"},{"windowLabel":second_window}]);
    assert_eq!(windows(first).await, expected);
    let restarted = editor_router(editors.clone(), DEFAULT_PORT);
    assert_eq!(windows(restarted.clone()).await, expected);
    editors.window_closed("main");
    assert_eq!(
        windows(restarted).await,
        json!([{"windowLabel":second_window}])
    );
}

#[test]
fn request_from_previous_activation_cannot_be_used_after_restart() {
    use std::sync::mpsc;
    use tauri::ipc::Channel;
    use uuid::Uuid;

    let editors = bridge::PendingRequests::default();
    let (sender, receiver) = mpsc::channel::<Uuid>();
    editors
        .connect(
            "main",
            Channel::new(move |body| {
                let payload: Value = body.deserialize().unwrap();
                sender
                    .send(serde_json::from_value(payload["requestId"].clone()).unwrap())
                    .unwrap();
                Ok(())
            }),
        )
        .unwrap();
    let port = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let (server, activate) = Server::bind(port, editors.clone()).unwrap();
    activate.send(()).unwrap();
    let mut client = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
    let body = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": "hop_get_document", "arguments": {"windowLabel": "main"}}
    })
    .to_string();
    write!(
        client,
        "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\
        Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\n\
        MCP-Protocol-Version: 2025-06-18\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    )
    .unwrap();
    let id = receiver.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(editors.is_active("main", id));
    drop(server);
    assert!(!editors.is_active("main", id));
    let (_restarted, activate) = Server::bind(port, editors.clone()).unwrap();
    activate.send(()).unwrap();
    assert!(!editors.is_active("main", id));
    assert!(editors.complete("main", id, Some(json!({})), None).is_err());
}
