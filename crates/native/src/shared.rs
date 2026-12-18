use napi::{Env, JsValue, Result, bindgen_prelude::*, sys};
use serde::{Serialize, de::DeserializeOwned};

// Shared records use Serde's field names and omission rules in both directions.
// Arbitrary daemon payloads go through DaemonJson instead.
pub struct Shared<T>(pub T);

impl<T: Serialize> ToNapiValue for Shared<T> {
    unsafe fn to_napi_value(env: sys::napi_env, value: Self) -> Result<sys::napi_value> {
        Ok(Env::from_raw(env).to_js_value(&value.0)?.raw())
    }
}

impl<T: DeserializeOwned> FromNapiValue for Shared<T> {
    unsafe fn from_napi_value(env: sys::napi_env, value: sys::napi_value) -> Result<Self> {
        // SAFETY: napi-rs supplies a live handle in this callback's environment.
        // Unknown accepts any JS value; Serde copies it before the callback returns.
        let value = unsafe { Unknown::from_napi_value(env, value)? };
        Env::from_raw(env).from_js_value(value).map(Self)
    }
}
