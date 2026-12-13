use std::env::{self, VarError};
use std::ffi::OsString;
use std::sync::LazyLock;

pub fn name(suffix: &str) -> String {
    static PREFIX: LazyLock<String> = LazyLock::new(|| env!("PRODUCT_ID").replace('-', "_"));
    format!("{}_{suffix}", *PREFIX)
}

pub fn var(suffix: &str) -> Result<String, VarError> {
    env::var(name(suffix))
}

pub fn var_os(suffix: &str) -> Option<OsString> {
    env::var_os(name(suffix))
}

pub fn enabled(suffix: &str) -> bool {
    var(suffix).as_deref() == Ok("1")
}
