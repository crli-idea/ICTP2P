use super::{Arc, BTreeMap, Duration, Key, LIMIT, Member, Mutex, Reservation, mpsc};
use crate::{device::random_id, directory::field};
use serde_json::{Value, json};

pub(super) struct Request {
    pub(super) lease: Lease,
    pub(super) channel: Channel,
}
pub(super) struct Channel {
    pub(super) key: Key,
    pub(super) incoming: bool,
    pub(super) listener: Reservation,
    pub(super) ticket: String,
    pub(super) proof: String,
    pub(super) expires: tokio::time::Instant,
}
const RENEWAL: Duration = Duration::from_secs(12);
struct Session {
    key: Key,
    incoming: bool,
    binding: String,
    expires: tokio::time::Instant,
}
type Sessions = Arc<Mutex<BTreeMap<String, Session>>>;
pub(super) struct Lease {
    id: String,
    sessions: Sessions,
}
impl Lease {
    pub(super) async fn expired(&self) {
        loop {
            let deadline = self.sessions.lock().unwrap()[&self.id].expires;
            if deadline <= tokio::time::Instant::now() {
                return;
            }
            tokio::time::sleep_until(deadline).await;
        }
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        self.sessions.lock().unwrap().remove(&self.id);
    }
}
#[derive(Clone)]
pub struct Route {
    tx: mpsc::Sender<Request>,
    sessions: Sessions,
    members: Arc<BTreeMap<String, Member>>,
}
impl Route {
    pub(super) fn new(tx: mpsc::Sender<Request>, members: Arc<BTreeMap<String, Member>>) -> Self {
        Self {
            tx,
            members,
            sessions: Sessions::default(),
        }
    }
    pub fn open(&self, op: &str, params: &Value) -> peer::Result<Value> {
        let id = field(params, "device")?;
        let service = field(params, "service")?;
        if !crate::device::valid(id)
            || service.len() > 48
            || !service
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-._".contains(&c))
        {
            return Err("invalid_route");
        }
        if !self.members.contains_key(id) {
            return Err("not_member");
        }
        let key = (id.to_owned(), service.to_owned());
        let incoming = op == "accept";
        if params.get("check").is_some() {
            if params["check"] != true {
                return Err("invalid_route");
            }
            let session = field(params, "stream")?;
            let now = tokio::time::Instant::now();
            let mut sessions = self.sessions.lock().map_err(|_| "worker")?;
            let active = sessions
                .get_mut(session)
                .filter(|s| s.key == key && s.incoming == incoming && s.expires > now)
                .ok_or("stale_stream")?;
            active.expires = now + RENEWAL;
            return Ok(json!({"ok":true, "binding":active.binding}));
        }
        self.issue(key, incoming)
    }

    fn issue(&self, key: Key, incoming: bool) -> peer::Result<Value> {
        let listener = Reservation::bind("127.0.0.1:0").map_err(|_| "bind")?;
        listener.set_nonblocking(true).map_err(|_| "bind")?;
        let port = listener.local_addr().map_err(|_| "bind")?.port();
        let ticket = random_id().map_err(|_| "random")?;
        let proof = random_id().map_err(|_| "random")?;
        let stream = random_id().map_err(|_| "random")?;
        let binding = random_id().map_err(|_| "random")?;
        let response =
            json!({"port":port,"ticket":ticket,"proof":proof,"stream":stream,"binding":binding});
        self.sessions.lock().map_err(|_| "worker")?.insert(
            stream.clone(),
            Session {
                key: key.clone(),
                incoming,
                binding,
                expires: tokio::time::Instant::now() + RENEWAL,
            },
        );
        self.tx
            .try_send(Request {
                lease: Lease {
                    id: stream,
                    sessions: self.sessions.clone(),
                },
                channel: Channel {
                    key,
                    incoming,
                    expires: tokio::time::Instant::now() + LIMIT,
                    listener,
                    ticket,
                    proof,
                },
            })
            .map_err(|_| "busy")?;
        Ok(response)
    }
}
