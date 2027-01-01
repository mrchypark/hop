mod tools;

#[cfg(test)]
mod tests;

use std::{io, net::Ipv4Addr, thread};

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
use tokio::{net::TcpListener, runtime::Builder, sync::oneshot, task::AbortHandle};

use super::bridge;

pub(super) const DEFAULT_PORT: u16 = 32145;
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

fn editor_router(editors: bridge::PendingRequests, port: u16) -> Router {
    let handler = tools::Editor(move |tool: &'static str, arguments| {
        let editors = editors.clone();
        async move { bridge::request_editor(&editors, tool, arguments).await }
    });
    router(port, handler)
}

// Axum spawns a task for every accepted connection. Give each activation its
// own executor so stopping it also closes idle, partial and keep-alive requests.
pub(super) struct Server {
    task: AbortHandle,
    worker: Option<thread::JoinHandle<()>>,
}

impl Server {
    // Reserve the port, but don't process any requests until the preference
    // has been committed. Called from setup or a blocking worker, not async code.
    pub(super) fn bind(
        port: u16,
        editors: bridge::PendingRequests,
    ) -> io::Result<(Self, oneshot::Sender<()>)> {
        let runtime = Builder::new_current_thread().enable_all().build()?;
        let listener = runtime.block_on(TcpListener::bind((Ipv4Addr::LOCALHOST, port)))?;
        let (activate, ready) = oneshot::channel();
        let server = runtime.spawn(async move {
            if ready.await.is_ok() {
                let _ = axum::serve(listener, editor_router(editors, port)).await;
            }
        });
        let task = server.abort_handle();
        let worker = thread::Builder::new()
            .name("hop-mcp".into())
            .spawn(move || {
                let _ = runtime.block_on(server);
                // Don't wait for CPU-only export repairs already running.
                runtime.shutdown_background();
            })?;
        Ok((
            Self {
                task,
                worker: Some(worker),
            },
            activate,
        ))
    }

    pub(super) fn running(&self) -> bool {
        !self.task.is_finished()
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
        if let Some(worker) = self.worker.take() {
            // Return only after the listener and accepted sockets are released.
            let _ = worker.join();
        }
    }
}
