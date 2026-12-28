use super::Actions;
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, header},
    response::Html,
    routing::{get, post},
};
use serde_json::{Value, json};

pub fn router(actions: Actions) -> Router {
    let routes = Router::new()
        .route(
            "/",
            get(|| async { Html(include_str!("../../web/index.html")) }),
        )
        .route(
            "/app.js",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/javascript")],
                    include_str!("../../web/app.js"),
                )
            }),
        )
        .route("/api/{op}", post(api))
        .with_state(actions.clone());
    actions.web.protect(routes)
}

async fn api(
    State(actions): State<Actions>,
    Path(op): Path<String>,
    headers: HeaderMap,
    Json(params): Json<Value>,
) -> local_web::Api {
    if op == "login" {
        return actions.web.login(&params);
    }
    actions.web.check(&headers)?;
    match op.as_str() {
        "list" | "devices" | "requests" | "status" | "sync" | "create" | "join" | "invite"
        | "approve" | "reject" | "resume" | "disconnect" => Ok(Json(
            actions
                .execute(&op, &params)
                .unwrap_or_else(|error| json!({"error":error})),
        )),
        _ => Err(StatusCode::NOT_FOUND),
    }
}
