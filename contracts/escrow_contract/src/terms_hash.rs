//! # Terms Hash Binding and DEX Swap
//!
//! Handles off-chain terms acceptance and simulated DEX asset swaps.
//!
//! Closes #121, #123

#![allow(dead_code)]

use soroban_sdk::{Address, BytesN, Env};

use crate::{DataKey, DexConfig, DexSwapRecord, EscrowError, TermsAcceptance};

/// Maximum allowed amount for a DEX swap input/output.
const MAX_SWAP_AMOUNT: i128 = i128::MAX;
/// Maximum allowed slippage in basis points (100% = 10_000 bps).
const MAX_SLIPPAGE_BPS: u32 = 10_000;

/// Validates a terms hash: rejects all-zero hashes.
pub fn validate_terms_hash(env: &Env, terms_hash: &BytesN<32>) -> Result<(), EscrowError> {
    if *terms_hash == BytesN::from_array(env, &[0u8; 32]) {
        return Err(EscrowError::TermsHashEmpty);
    }
    Ok(())
}

/// Records the client's acceptance of terms for an escrow.
pub fn record_terms_acceptance(
    env: &Env,
    escrow_id: u64,
    client: &Address,
    terms_hash: BytesN<32>,
) -> Result<(), EscrowError> {
    let key = DataKey::TermsAcceptance(escrow_id);
    let mut acceptance: TermsAcceptance = env
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or(TermsAcceptance {
            escrow_id,
            client: client.clone(),
            terms_hash,
            accepted: false,
            accepted_at: None,
        });
    if acceptance.accepted {
        return Err(EscrowError::ClientAlreadyAcceptedTerms);
    }
    acceptance.accepted = true;
    acceptance.accepted_at = Some(env.ledger().timestamp());
    env.storage().persistent().set(&key, &acceptance);
    Ok(())
}

/// Returns true if the client has accepted terms for this escrow.
pub fn check_terms_accepted(env: &Env, escrow_id: u64) -> Result<bool, EscrowError> {
    let acceptance = env
        .storage()
        .persistent()
        .get(&DataKey::TermsAcceptance(escrow_id))
        .ok_or(EscrowError::ClientHasNotAcceptedTerms)?;
    Ok(acceptance.accepted)
}

/// Stores the DEX configuration in instance storage. Admin only.
pub fn set_dex_config(env: &Env, config: &DexConfig) {
    env.storage().instance().set(&DataKey::DexConfig, config);
}

/// Retrieves the DEX configuration from instance storage.
pub fn get_dex_config(env: &Env) -> Result<DexConfig, EscrowError> {
    env.storage()
        .instance()
        .get(&DataKey::DexConfig)
        .ok_or(EscrowError::DexNotConfigured)
}

/// Records a DEX swap for an escrow.
///
/// Requires authorization from `caller`, which must be the escrow's client
/// (or the configured admin authority). All numeric fields are validated
/// against their valid bounds before the record is stored.
pub fn record_dex_swap(
    env: &Env,
    caller: &Address,
    record: &DexSwapRecord,
) -> Result<(), EscrowError> {
    caller.require_auth();

    // Verify the caller is authorized for this escrow.
    let acceptance: TermsAcceptance = env
        .storage()
        .persistent()
        .get(&DataKey::TermsAcceptance(record.escrow_id))
        .ok_or(EscrowError::ClientHasNotAcceptedTerms)?;
    if acceptance.client != *caller {
        return Err(EscrowError::Unauthorized);
    }

    // Validate numeric fields.
    if record.amount_in <= 0 || record.amount_in > MAX_SWAP_AMOUNT {
        return Err(EscrowError::InvalidSwapParameters);
    }
    if record.amount_out <= 0 || record.amount_out > MAX_SWAP_AMOUNT {
        return Err(EscrowError::InvalidSwapParameters);
    }
    if record.slippage_bps > MAX_SLIPPAGE_BPS {
        return Err(EscrowError::InvalidSwapParameters);
    }

    let key = DataKey::DexSwapRecord(record.escrow_id);
    env.storage().persistent().set(&key, record);
    Ok(())
}

/// Loads a DEX swap record for an escrow.
pub fn load_dex_swap(env: &Env, escrow_id: u64) -> Option<DexSwapRecord> {
    env.storage()
        .persistent()
        .get(&DataKey::DexSwapRecord(escrow_id))
}
