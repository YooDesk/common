//! Short-lived, scoped refresh proofs. Passwords/invitation secrets never enter browser storage.
use super::*;

impl AccessAuthority {
    pub(crate) fn connector_refresh_proof(
        &self,
        context: &AccessContext,
    ) -> Result<String, ApiError> {
        let key = self.key_digest.lock().unwrap();
        let state = self.lock_state();
        let session = state
            .sessions
            .get(&context.session_id)
            .ok_or_else(unauthorized)?;
        let _remote = session
            .remote
            .as_ref()
            .filter(|remote| remote.unlocked)
            .ok_or_else(unauthorized)?;
        let expires = std::cmp::min(
            self.clock.now() + Duration::from_secs(300),
            context.expires_at,
        )
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_err(|_| unauthorized())?
        .as_secs();
        let body = format!("r1.{expires}.{:032x}", context.session_id);
        let signed = [body.as_bytes(), session.token_digest.as_slice()].concat();
        let signing = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, &*key);
        let signature = ring::hmac::sign(&signing, &signed);
        let hex: String = signature
            .as_ref()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        Ok(format!("{body}.{hex}"))
    }

    pub(crate) fn resume_connector(
        &self,
        context: &AccessContext,
        proof: &str,
    ) -> Result<(), ApiError> {
        let (body, signature) = proof.rsplit_once('.').ok_or_else(unauthorized)?;
        let (expires, id) = body
            .strip_prefix("r1.")
            .and_then(|rest| rest.split_once('.'))
            .ok_or_else(unauthorized)?;
        let expires = expires.parse::<u64>().map_err(|_| unauthorized())?;
        let now = self
            .clock
            .now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map_err(|_| unauthorized())?
            .as_secs();
        if expires <= now || signature.len() != 64 {
            return Err(unauthorized());
        }
        let bytes: Vec<u8> = (0..64)
            .step_by(2)
            .map(|i| {
                signature
                    .get(i..i + 2)
                    .and_then(|hex| u8::from_str_radix(hex, 16).ok())
            })
            .collect::<Option<_>>()
            .ok_or_else(unauthorized)?;
        let key = self.key_digest.lock().unwrap();
        let signing = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, &*key);
        let id = u64::from_str_radix(id, 16).map_err(|_| unauthorized())?;
        // The MAC binds a non-secret session ID and its private digest; never expose the bearer token.
        let source = self.resolve(id, AccessMode::Bearer)?;
        let mut state = self.lock_state();
        let original = state
            .sessions
            .get(&source.session_id)
            .ok_or_else(unauthorized)?;
        let signed = [body.as_bytes(), original.token_digest.as_slice()].concat();
        ring::hmac::verify(&signing, &signed, &bytes).map_err(|_| unauthorized())?;
        let previous = original
            .remote
            .as_ref()
            .filter(|remote| remote.unlocked)
            .ok_or_else(unauthorized)?;
        let grant = original.invitation.clone();
        let capability = previous.capability.clone();
        let target = previous.target.clone();
        let scopes = previous.principal.scopes.clone();
        let session = state
            .sessions
            .get_mut(&context.session_id)
            .ok_or_else(unauthorized)?;
        let remote = session.remote.as_mut().ok_or_else(unauthorized)?;
        if remote.capability != capability
            || remote.target != target
            || remote.principal.scopes != scopes
        {
            return Err(unauthorized());
        }
        remote.unlocked = true;
        session.invitation = grant;
        Ok(())
    }
}
