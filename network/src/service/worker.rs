use super::{Job, Settings, Shared};
use crate::{
    directory::{Directory, Registry, field, now},
    engine::Link,
};
use peer::Result;
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::PathBuf, time::Duration};
use tokio::{
    sync::mpsc,
    time::{self, MissedTickBehavior},
};

pub struct Worker {
    reg: Registry,
    settings: Settings,
    dir: PathBuf,
    view: Shared,
    directory: Directory,
    links: BTreeMap<String, Link>,
    paused: BTreeMap<String, String>,
    last_sync: Option<u64>,
    error: Option<&'static str>,
}
impl Worker {
    pub fn new(reg: Registry, settings: Settings, dir: PathBuf, view: Shared) -> Result<Self> {
        let paused = match std::fs::read(dir.join("paused.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| "invalid_pause_state")?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(_) => return Err("storage"),
        };
        let worker = Self {
            reg,
            settings,
            dir,
            view,
            directory: Directory::default(),
            links: BTreeMap::new(),
            paused,
            last_sync: None,
            error: None,
        };
        worker.publish();
        Ok(worker)
    }

    pub async fn run(mut self, mut rx: mpsc::Receiver<Job>) {
        let mut poll = time::interval(Duration::from_secs(5));
        let mut sample = time::interval(Duration::from_millis(700));
        poll.set_missed_tick_behavior(MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _=poll.tick()=>{let _=self.sync().await;},
                _=sample.tick()=>{
                    if self.last_sync.is_some_and(|t| now().saturating_sub(t)>30) { self.links.clear(); }
                    self.publish()
                },
                Some(job)=rx.recv()=>{
                    let outcome=match self.handle(&job).await {
                        Ok(value)=>json!({"done":true,"result":value}),
                        Err(e)=>json!({"done":true,"error":e})
                    };
                    self.publish();
                    if let Ok(mut v)=self.view.lock() && let Some(entry)=v.tasks.get_mut(&job.id){entry.1=outcome;}
                }
            }
        }
    }
    async fn handle(&mut self, job: &Job) -> Result<Value> {
        match job.op.as_str() {
            "sync" => self.sync().await?,
            "disconnect" | "resume" => {
                let id = field(&job.params, "network")?;
                let group = self.directory.find(id)?;
                let mut updated = self.paused.clone();
                if job.op == "disconnect" {
                    updated.insert(id.into(), group.me.membership.clone());
                } else {
                    updated.remove(id);
                }
                let mut file = tempfile::NamedTempFile::new_in(&self.dir).map_err(|_| "storage")?;
                serde_json::to_writer(&mut file, &updated).map_err(|_| "storage")?;
                file.persist(self.dir.join("paused.json"))
                    .map_err(|_| "storage")?;
                self.paused = updated;
                self.links.remove(id);
                self.reconcile();
            }
            op => {
                let result = self.reg.change(&self.directory, op, &job.params).await?;
                // A committed change is never replayed even if refreshing its view failed.
                if op != "invite" {
                    let _ = self.sync().await;
                }
                return Ok(result);
            }
        }
        Ok(json!({"ok":true}))
    }
    async fn sync(&mut self) -> Result<()> {
        match self.reg.sync().await {
            Ok(view) => {
                self.error = None;
                self.last_sync = Some(now());
                self.directory = view;
                self.reconcile();
                Ok(())
            }
            Err(err) => {
                self.error = Some(err);
                Err(err)
            }
        }
    }

    fn reconcile(&mut self) {
        self.links
            .retain(|id, link| self.directory.find(id).is_ok_and(|g| link.current(g)));
        for g in &self.directory.networks {
            if self.paused.get(&g.id) == Some(&g.me.membership) {
                continue;
            }
            self.links
                .entry(g.id.clone())
                .or_insert_with(|| Link::start(g, &self.settings, &self.reg.device));
        }
    }
    fn publish(&self) {
        let mut networks = vec![];
        let mut members = BTreeMap::new();
        for g in &self.directory.networks {
            let link = self.links.get(&g.id);
            let mut summary = link
                .map(Link::summary)
                .unwrap_or_else(|| json!({"engine":"paused","seed":false}));
            let mut rows = vec![];
            for (id, member) in &g.members {
                let route = link.and_then(|l| l.direct(member.ip));
                rows.push(json!({"device":id,"name":member.name,"ip":member.ip,
                    "local":id==&self.reg.device.id,"direct":route.is_some(),"link":route}));
            }
            summary["direct"] = json!(rows.iter().filter(|v| v["direct"] == true).count());
            summary["id"] = json!(g.id);
            summary["label"] = json!(g.label);
            summary["ip"] = json!(g.me.ip);
            summary["owner"] = json!(g.owner);
            summary["invite"] = json!(g.invite);
            summary["members"] = json!(rows.len());
            networks.push(summary);
            members.insert(g.id.clone(), Value::Array(rows));
        }
        if let Ok(mut v) = self.view.lock() {
            v.routes = self
                .links
                .iter()
                .map(|(k, l)| (k.clone(), l.route.clone()))
                .collect();
            v.members = members;
            v.requests = self.directory.requests();
            v.status = json!({"device":self.reg.device.id,"networks":networks,
                "last_sync":self.last_sync,"sync_error":self.error});
        }
    }
}
