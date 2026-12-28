//! The Rust server of the request benchmark.

use axum::{
    Json, Router,
    extract::{Path, Query, Request},
    http::{HeaderMap, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    serve::ListenerExt,
};
use serde::{Deserialize, Serialize};
use tokio::net::TcpListener;

#[derive(Serialize, Deserialize)]
struct Data {
    text: String,
    num: f64,
    bool: bool,
}

#[derive(Serialize)]
struct Echoed {
    params: Data,
    query: Data,
    body: Data,
}

#[derive(Serialize)]
struct Health {
    ok: bool,
}

#[derive(Serialize)]
struct Failure {
    error: &'static str,
}

async fn request_id(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    let id = format!("{:x}", rand::random::<u64>());
    response.headers_mut().insert(
        "x-request-id",
        HeaderValue::try_from(id).expect("hex digits make a valid header value"),
    );
    response
}

async fn require_api_key(request: Request, next: Next) -> Response {
    if request
        .headers()
        .get("x-api-key")
        .is_some_and(|key| key == "benchmark")
    {
        return next.run(request).await;
    }
    let failure = Failure {
        error: "Unauthorized",
    };
    (StatusCode::UNAUTHORIZED, Json(failure)).into_response()
}

async fn echo(
    Path(params): Path<Data>,
    Query(query): Query<Data>,
    headers: HeaderMap,
    Json(body): Json<Data>,
) -> impl IntoResponse {
    let mut echoed_headers = HeaderMap::new();
    for name in ["text", "num", "bool"] {
        if let Some(value) = headers.get(name) {
            echoed_headers.insert(name, value.clone());
        }
    }
    (
        echoed_headers,
        Json(Echoed {
            params,
            query,
            body,
        }),
    )
}

#[tokio::main]
async fn main() {
    let app = Router::new()
        .route("/health", get(async || Json(Health { ok: true })))
        .route(
            "/api/test/{text}/{num}/{bool}",
            post(echo).route_layer(middleware::from_fn(require_api_key)),
        )
        .layer(middleware::from_fn(request_id));

    let port = std::env::var("PORT").unwrap_or_else(|_| "3043".to_owned());
    let listener = TcpListener::bind(format!("0.0.0.0:{port}"))
        .await
        .expect("Cannot bind the port")
        // Node and Go turn TCP_NODELAY on by default.
        .tap_io(|stream| {
            let _ = stream.set_nodelay(true);
        });
    axum::serve(listener, app)
        .await
        .expect("Cannot serve requests");
}
