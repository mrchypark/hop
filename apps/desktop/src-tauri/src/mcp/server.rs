mod tools;

#[cfg(test)]
mod tests;

use std::{env, net::Ipv4Addr};

use axum::{
    extract::{Request, State},
    http::{header, StatusCode},
    middleware::{from_fn_with_state, Next},
    response::{IntoResponse, Response},
    Router,
};
use rmcp::{
    transport::streamable_http_server::{
        session::local::LocalSessionManager, StreamableHttpServerConfig, StreamableHttpService,
    },
    ServerHandler,
};
use tokio::net::TcpListener;

use super::bridge;

const DEFAULT_PORT: u16 = 32145;
// Includes the JSON-RPC envelope and base64 expansion of an 8 MiB document.
const MAX_BODY_BYTES: usize = 12 * 1024 * 1024;

// Only native clients on the same machine should be able to call the editor.
async fn local_only(State(host): State<String>, request: Request, next: Next) -> Response {
    let headers = request.headers();
    let mut hosts = headers.get_all(header::HOST).iter();
    if headers.contains_key(header::ORIGIN)
        || headers.contains_key("sec-fetch-site")
        || hosts.next().map(|value| value.as_bytes()) != Some(host.as_bytes())
        || hosts.next().is_some()
        || request
            .uri()
            .authority()
            .is_some_and(|a| a.as_str() != host)
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    next.run(request).await
}

fn router(port: u16, handler: impl ServerHandler + Clone + 'static) -> Router {
    let host = format!("{}:{port}", Ipv4Addr::LOCALHOST);
    let config = StreamableHttpServerConfig::default()
        .with_legacy_session_mode(false)
        .with_json_response(true)
        .with_allowed_hosts([host.clone()])
        .with_max_request_body_bytes(MAX_BODY_BYTES);
    let service = StreamableHttpService::<_, LocalSessionManager>::new(
        move || Ok(handler.clone()),
        Default::default(),
        config,
    );
    Router::new()
        .route_service("/mcp", service)
        .route_layer(from_fn_with_state(host, local_only))
}

fn configured_port() -> Option<u16> {
    if env::var("HOP_MCP").as_deref() != Ok("1") {
        return None;
    }
    match env::var("HOP_MCP_PORT") {
        Err(env::VarError::NotPresent) => Some(DEFAULT_PORT),
        Ok(value) if value.bytes().all(|byte| byte.is_ascii_digit()) => {
            value.parse().ok().filter(|port| *port > 0)
        }
        _ => None,
    }
}

pub(super) fn start(app: &tauri::AppHandle) {
    let Some(port) = configured_port() else {
        return;
    };

    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Ok(listener) = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await else {
            eprintln!("HOP: local MCP listener unavailable");
            return;
        };
        let handler = tools::Editor(move |tool: &'static str, arguments| {
            let app = app.clone();
            async move { bridge::dispatch(&app, tool, arguments).await }
        });
        if axum::serve(listener, router(port, handler)).await.is_err() {
            eprintln!("HOP: local MCP server stopped");
        }
    });
}
