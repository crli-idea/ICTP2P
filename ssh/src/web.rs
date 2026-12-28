use crate::{
    App, client,
    transport::{ProviderError, Target, call},
};
use axum::{
    Json, Router,
    extract::{
        Path, State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::time::timeout;
type Shared = Arc<App>;
fn provider_result(result: Result<Value, ProviderError>) -> Response {
    match result {
        Ok(value) => Json(value).into_response(),
        Err(e) => (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"error":e.0}))).into_response(),
    }
}

pub fn router(app: Shared) -> Router {
    app.web.protect(
        Router::new()
            .route(
                "/",
                get(|| async { axum::response::Html(include_str!("../web/index.html")) }),
            )
            .route("/assets/{file}", get(asset))
            .route("/api/{op}", post(api))
            .route("/terminal", get(upgrade))
            .with_state(app.clone()),
    )
}
async fn asset(Path(file): Path<String>) -> Response {
    let (mime, body) = match file.as_str() {
        "app.js" => ("text/javascript", include_str!("../web/app.js")),
        "app.css" => ("text/css", include_str!("../web/app.css")),
        "term.js" => (
            "text/javascript",
            include_str!("../node_modules/@xterm/xterm/lib/xterm.js"),
        ),
        "fit.js" => (
            "text/javascript",
            include_str!("../node_modules/@xterm/addon-fit/lib/addon-fit.js"),
        ),
        "term.css" => (
            "text/css",
            include_str!("../node_modules/@xterm/xterm/css/xterm.css"),
        ),
        "licenses" => (
            "text/plain",
            concat!(
                include_str!("../node_modules/@xterm/xterm/LICENSE"),
                "\n",
                include_str!("../node_modules/@xterm/addon-fit/LICENSE")
            ),
        ),
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    ([(header::CONTENT_TYPE, mime)], body).into_response()
}
async fn api(
    State(app): State<Shared>,
    Path(op): Path<String>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Result<Response, StatusCode> {
    if op == "login" {
        return app.web.login(&input).map(IntoResponse::into_response);
    }
    app.web.check(&headers)?;
    let offline = StatusCode::SERVICE_UNAVAILABLE;
    let client = app.peer().map_err(|_| offline)?;
    let value = match op.as_str() {
        "status" => app.status(),
        "networks" => {
            return Ok(provider_result(
                call(&client, "network.list", json!({})).await,
            ));
        }
        "devices" => {
            return Ok(provider_result(
                call(
                    &client,
                    "network.devices",
                    json!({"network":input["network"]}),
                )
                .await,
            ));
        }
        "allow" | "revoke" => {
            let target = serde_json::from_value(input).map_err(|_| StatusCode::BAD_REQUEST)?;
            app.authorize(&op, target)
                .map_err(|_| StatusCode::CONFLICT)?
        }
        _ => return Err(StatusCode::NOT_FOUND),
    };
    Ok(Json(value).into_response())
}
async fn upgrade(State(app): State<Shared>, ws: WebSocketUpgrade) -> Response {
    ws.max_message_size(65536)
        .max_frame_size(65536)
        .on_upgrade(move |ws| terminal(app, ws))
}
#[derive(Deserialize)]
struct Hello {
    token: String,
    target: Target,
}
async fn terminal(app: Shared, mut ws: WebSocket) {
    let Ok(Some(Ok(Message::Text(text)))) = timeout(Duration::from_secs(4), ws.recv()).await else {
        return;
    };
    let Ok(hello) = serde_json::from_str::<Hello>(&text) else {
        return;
    };
    if !app.web.valid(&hello.token) {
        return;
    }
    let Ok(_slot) = app.slots.try_acquire() else {
        return;
    };
    let Ok(c) = app.peer() else { return };
    let result = timeout(app.life, client::session(&mut ws, hello.target, c)).await;
    let state = match result {
        Ok(Ok(())) => "closed",
        Err(_) => "expired",
        Ok(Err(err)) => err
            .downcast_ref::<ProviderError>()
            .map_or("unavailable", |e| e.0),
    };
    let _ = ws.send(Message::Text(state.into())).await;
    let _ = ws.send(Message::Close(None)).await;
}
