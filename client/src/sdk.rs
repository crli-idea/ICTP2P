//! Built-in plugin contract. The host authenticates and scopes each call before dispatch.
use anyhow::Result;
use serde_json::{Map, Value};
use std::{future::Future, path::Path, pin::Pin};
use tokio::net::TcpStream;
pub type Task<'a, T> = Pin<Box<dyn Future<Output = Result<T>> + Send + 'a>>;
pub struct Call<'a> {
    pub dir: &'a Path,
    pub peer: &'a str,
    pub request: &'a Value,
    pub config: &'a Value,
    pub grants: &'a Map<String, Value>,
}
pub enum Response {
    Data(Value),
    Stream(TcpStream),
    Ssh(Box<crate::plugins::native_ssh::Login>),
}
pub trait Plugin: Sync {
    fn start<'a>(&'a self, input: &'a Value, dir: &'a Path, reserved: &'a [u16])
    -> Task<'a, Value>;
    fn open<'a>(&'a self, call: Call<'a>) -> Task<'a, Response>;
}
pub enum Builtin {
    Device(&'static dyn Plugin),
    Download,
}
pub struct Manifest {
    pub manifest: &'static str,
    pub id: &'static str,
    pub name: &'static str,
    pub action: &'static str,
    pub implementation: Builtin,
}
