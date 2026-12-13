use serde::de::{DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value};

/// 递归解析 JSON，同时在每个对象内拒绝重复键。
/// 作为 `next_value_seed`/`next_element_seed` 使用的种子，递归沿用同一严格解析。
#[derive(Clone, Copy, Default)]
pub(super) struct StrictJson<const LIMIT: usize>(usize);

impl<'de, const LIMIT: usize> DeserializeSeed<'de> for StrictJson<LIMIT> {
    type Value = Value;

    fn deserialize<Parser: serde::Deserializer<'de>>(
        self,
        parser: Parser,
    ) -> Result<Value, Parser::Error> {
        if self.0 > LIMIT {
            return Err(serde::de::Error::custom("control JSON nesting limit"));
        }
        parser.deserialize_any(self)
    }
}

impl<'de, const LIMIT: usize> Visitor<'de> for StrictJson<LIMIT> {
    type Value = Value;

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("bounded unique-member JSON")
    }

    fn visit_bool<Error>(self, value: bool) -> Result<Value, Error> {
        Ok(value.into())
    }

    fn visit_i64<Error>(self, value: i64) -> Result<Value, Error> {
        Ok(value.into())
    }

    fn visit_u64<Error>(self, value: u64) -> Result<Value, Error> {
        Ok(value.into())
    }

    fn visit_f64<Error: serde::de::Error>(self, value: f64) -> Result<Value, Error> {
        Number::from_f64(value)
            .map(Value::Number)
            .ok_or_else(|| Error::custom("nonfinite JSON number"))
    }

    fn visit_str<Error>(self, value: &str) -> Result<Value, Error> {
        Ok(value.into())
    }

    fn visit_unit<Error>(self) -> Result<Value, Error> {
        Ok(Value::Null)
    }

    fn visit_seq<Seq: SeqAccess<'de>>(self, mut seq: Seq) -> Result<Value, Seq::Error> {
        let mut items = Vec::new();
        while let Some(item) = seq.next_element_seed(Self(self.0 + 1))? {
            items.push(item);
        }
        Ok(Value::Array(items))
    }

    fn visit_map<Object: MapAccess<'de>>(self, mut map: Object) -> Result<Value, Object::Error> {
        let mut object = Map::new();
        while let Some(key) = map.next_key::<String>()? {
            if object.contains_key(&key) {
                return Err(serde::de::Error::custom("duplicate JSON object member"));
            }
            object.insert(key, map.next_value_seed(Self(self.0 + 1))?);
        }
        Ok(Value::Object(object))
    }
}
