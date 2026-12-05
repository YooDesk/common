//! Explicit, unadvertised carrier-lanes.v1 signaling wrappers; never log SDP or ICE values.
use crate::carrier_lanes::{Binding, Kind, Role, PROTOCOL};
use anyhow::{ensure, Result};

pub const MAX_SDP: usize = 49152;
const MAX_LINES: usize = 256;
const SDP_PREFIX: &str = "a=x-raccess-lane:";
const CANDIDATE_PREFIX: &str = "raccess-lane-v1:";

fn role(value: &str) -> Result<Role> {
    match value {
        "interactive" => Ok(Role::Interactive),
        "bulk" => Ok(Role::Bulk),
        "media" => Ok(Role::Media),
        _ => anyhow::bail!("carrier signaling role"),
    }
}
fn generation(role: Role, value: &str) -> Result<u64> {
    Binding {
        protocol: PROTOCOL.into(),
        kind: Kind::Bind,
        role,
        generation: value.into(),
    }
    .generation()
}
fn marker(line: &str) -> bool {
    line.get(..SDP_PREFIX.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(SDP_PREFIX))
}
fn lines(sdp: &str) -> Result<Vec<&str>> {
    ensure!(
        !sdp.is_empty() && sdp.len() <= MAX_SDP && sdp.ends_with("\r\n"),
        "carrier SDP size or framing"
    );
    let lines: Vec<_> = sdp.split_terminator("\r\n").take(MAX_LINES + 1).collect();
    ensure!(
        lines.len() <= MAX_LINES && lines.first() == Some(&"v=0"),
        "carrier SDP header or lines"
    );
    ensure!(
        lines
            .iter()
            .all(|line| !line.contains(['\0', '\r', '\n']) && !line.starts_with([' ', '\t'])),
        "carrier SDP line"
    );
    let media: Vec<_> = lines.iter().filter(|line| line.starts_with("m=")).collect();
    ensure!(
        media.len() == 1 && media[0].starts_with("m=application "),
        "carrier SDP media scope"
    );
    Ok(lines)
}

#[derive(Debug, PartialEq, Eq)]
pub struct Description {
    pub role: Role,
    pub generation: u64,
    pub sdp: String,
}

pub fn encode_sdp(sdp: &str, role: Role, generation: u64) -> Result<String> {
    Binding::new(Kind::Bind, role, generation)?;
    let mut lines = lines(sdp)?;
    ensure!(
        lines.len() < MAX_LINES && !lines.iter().any(|line| marker(line)),
        "carrier SDP already tagged or full"
    );
    let tag = format!("{SDP_PREFIX}1 {} {generation}", role.name());
    ensure!(sdp.len() + tag.len() + 2 <= MAX_SDP, "carrier SDP size");
    let index = lines
        .iter()
        .position(|line| line.starts_with("m="))
        .unwrap();
    lines.insert(index, &tag);
    Ok(lines.join("\r\n") + "\r\n")
}

pub fn decode_sdp(sdp: &str) -> Result<Description> {
    let mut lines = lines(sdp)?;
    let markers: Vec<_> = lines
        .iter()
        .enumerate()
        .filter(|(_, line)| marker(line))
        .map(|(i, _)| i)
        .collect();
    ensure!(markers.len() == 1, "carrier SDP role marker");
    let index = markers[0];
    ensure!(
        index
            < lines
                .iter()
                .position(|line| line.starts_with("m="))
                .unwrap(),
        "carrier SDP session role"
    );
    let tag = lines[index]
        .strip_prefix(SDP_PREFIX)
        .ok_or_else(|| anyhow::anyhow!("carrier SDP role case"))?;
    let parts: Vec<_> = tag.split(' ').collect();
    ensure!(
        parts.len() == 3 && parts[0] == "1",
        "carrier SDP role version"
    );
    let role = role(parts[1])?;
    let generation = generation(role, parts[2])?;
    lines.remove(index);
    Ok(Description {
        role,
        generation,
        sdp: lines.join("\r\n") + "\r\n",
    })
}

#[derive(Debug, PartialEq, Eq)]
pub struct CandidateRoute {
    pub role: Role,
    pub generation: u64,
    pub username_fragment: Option<String>,
}

fn fragment(value: &str) -> Result<()> {
    ensure!(
        value.len() <= 256
            && value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/'),
        "carrier ICE fragment"
    );
    Ok(())
}

pub fn encode_candidate(
    role: Role,
    generation: u64,
    username_fragment: Option<&str>,
) -> Result<String> {
    Binding::new(Kind::Bind, role, generation)?;
    let raw = username_fragment.unwrap_or("");
    fragment(raw)?;
    Ok(format!(
        "{CANDIDATE_PREFIX}{}:{generation}:{raw}",
        role.name()
    ))
}

pub fn decode_candidate(tag: &str) -> Result<CandidateRoute> {
    ensure!(tag.len() <= 320, "carrier candidate route size");
    let raw = tag
        .strip_prefix(CANDIDATE_PREFIX)
        .ok_or_else(|| anyhow::anyhow!("carrier candidate route version"))?;
    let parts: Vec<_> = raw.splitn(3, ':').collect();
    ensure!(parts.len() == 3, "carrier candidate route shape");
    let role = role(parts[0])?;
    let generation = generation(role, parts[1])?;
    fragment(parts[2])?;
    Ok(CandidateRoute {
        role,
        generation,
        username_fragment: (!parts[2].is_empty()).then(|| parts[2].to_owned()),
    })
}

impl CandidateRoute {
    pub fn check_expected(&self, role: Role, generation: u64) -> Result<()> {
        ensure!(
            self.role == role && self.generation == generation,
            "carrier candidate scope mismatch"
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    #[test]
    fn shared_signaling_vectors_restore_sdp_and_candidate_fragments() {
        let vectors: Value =
            serde_json::from_str(include_str!("../carrier-lanes-signal-v1-vectors.json")).unwrap();
        for row in vectors["sdp"].as_array().unwrap() {
            let result = decode_sdp(row["text"].as_str().unwrap());
            assert_eq!(
                result.is_ok(),
                row["valid"].as_bool().unwrap(),
                "{}",
                row["name"]
            );
            if let Ok(value) = result {
                assert_eq!(value.role.name(), row["role"].as_str().unwrap());
                assert_eq!(
                    value.generation.to_string(),
                    row["generation"].as_str().unwrap()
                );
                assert_eq!(value.sdp, row["sdp"].as_str().unwrap());
                assert_eq!(
                    encode_sdp(&value.sdp, value.role, value.generation).unwrap(),
                    row["text"].as_str().unwrap()
                );
                assert!(
                    encode_sdp(row["text"].as_str().unwrap(), value.role, value.generation)
                        .is_err()
                );
            }
        }
        for row in vectors["candidates"].as_array().unwrap() {
            let result = decode_candidate(row["text"].as_str().unwrap());
            assert_eq!(
                result.is_ok(),
                row["valid"].as_bool().unwrap(),
                "{}",
                row["name"]
            );
            if let Ok(value) = result {
                assert_eq!(
                    value.username_fragment.as_deref(),
                    row["usernameFragment"].as_str()
                );
                assert_eq!(
                    encode_candidate(
                        value.role,
                        value.generation,
                        value.username_fragment.as_deref()
                    )
                    .unwrap(),
                    row["text"].as_str().unwrap()
                );
                value.check_expected(value.role, value.generation).unwrap();
                assert!(value.check_expected(value.role, 0).is_err());
            }
        }
    }

    #[test]
    fn existing_control_v2_shapes_and_authorization_binding_are_unchanged() {
        let codec = crate::control::Codec::new().unwrap();
        let clean = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
        let payload =
            json!({"sdp":encode_sdp(clean, Role::Media, 2).unwrap(),"negotiation_generation":"1"});
        let mut message = crate::control::Envelope {
            v: 2,
            kind: "offer".into(),
            request_id: "lane-offer".into(),
            connection_generation: "1".into(),
            session_id: Some("session".into()),
            payload,
        };
        let decoded = codec.decode(&codec.encode(&message).unwrap()).unwrap();
        decoded
            .check_binding("1", Some("session"), Some("1"))
            .unwrap();
        assert_eq!(
            decode_sdp(decoded.payload["sdp"].as_str().unwrap())
                .unwrap()
                .generation,
            2
        );
        message.kind = "ice_candidate".into();
        message.payload = json!({"candidate":{"candidate":"candidate:fixture", "usernameFragment":encode_candidate(Role::Media,2,None).unwrap()},"negotiation_generation":"1"});
        let decoded = codec.decode(&codec.encode(&message).unwrap()).unwrap();
        decoded
            .check_binding("1", Some("session"), Some("1"))
            .unwrap();
        decode_candidate(
            decoded.payload["candidate"]["usernameFragment"]
                .as_str()
                .unwrap(),
        )
        .unwrap()
        .check_expected(Role::Media, 2)
        .unwrap();
    }
}
