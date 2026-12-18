use napi::{Env, JsValue, Property, Result, bindgen_prelude::*, sys};
use serde_json::Value;

// The daemon can send arbitrary JSON keys, including in nested tool inputs.
// napi-rs's default map conversion assigns to __proto__, invoking its setter.
pub struct DaemonJson(pub Value);

impl DaemonJson {
    pub fn take(record: &mut Value, key: &str) -> Self {
        Self(record.get_mut(key).map(Value::take).unwrap_or_default())
    }
}

impl ToNapiValue for DaemonJson {
    unsafe fn to_napi_value(env: sys::napi_env, value: Self) -> Result<sys::napi_value> {
        let env = Env::from_raw(env);
        match value.0 {
            Value::Object(fields) => {
                let mut object = Object::new(&env)?;
                for (name, field) in fields {
                    if name == "__proto__" {
                        let property = Property::new()
                            .with_utf8_name(&name)?
                            .with_napi_value(&env, DaemonJson(field))?;
                        object.define_properties(&[property])?;
                    } else {
                        object.set(name, DaemonJson(field))?;
                    }
                }
                Ok(object.raw())
            }
            Value::Array(items) => {
                let mut array = env.create_array(items.len() as u32)?;
                for (index, item) in items.into_iter().enumerate() {
                    array.set(index as u32, DaemonJson(item))?;
                }
                Ok(array.raw())
            }
            scalar => Ok(scalar.into_unknown(&env)?.raw()),
        }
    }
}
