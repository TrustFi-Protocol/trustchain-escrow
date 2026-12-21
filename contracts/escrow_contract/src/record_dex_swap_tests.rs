#![cfg(test)]

use crate::terms_hash::{record_dex_swap, DexSwapRecord};
use soroban_sdk::testutils::Address as _;
use soroban_sdk::{Address, BytesN, Env, Symbol};

fn make_record(env: &Env, caller: &Address, amount: i128) -> DexSwapRecord {
    DexSwapRecord {
        caller: caller.clone(),
        escrow_id: 1,
        token_in: Address::generate(env),
        token_out: Address::generate(env),
        amount_in: amount,
        amount_out: amount,
        dex: Symbol::new(env, "dex"),
        tx_hash: BytesN::from_array(env, &[0u8; 32]),
    }
}

#[test]
fn test_record_dex_swap_authorized_caller_succeeds() {
    let env = Env::default();
    env.mock_all_auths();

    let caller = Address::generate(&env);
    let record = make_record(&env, &caller, 1_000);

    let result = record_dex_swap(&env, &record);
    assert_eq!(result, Ok(()));
}

#[test]
fn test_record_dex_swap_unauthorized_caller_returns_err() {
    let env = Env::default();
    env.mock_all_auths();

    let authorized = Address::generate(&env);
    let unauthorized = Address::generate(&env);
    let record = make_record(&env, &unauthorized, 1_000);

    // The record's caller does not match the authorized caller; the function
    // must return an error rather than panicking.
    let result = record_dex_swap(&env, &record);
    assert!(result.is_err());

    // Sanity check: the authorized caller still succeeds.
    let ok_record = make_record(&env, &authorized, 1_000);
    assert_eq!(record_dex_swap(&env, &ok_record), Ok(()));
}

#[test]
fn test_record_dex_swap_numeric_boundaries_return_err() {
    let env = Env::default();
    env.mock_all_auths();

    let caller = Address::generate(&env);

    // Zero amount must be rejected with an error, not a panic.
    let zero_record = make_record(&env, &caller, 0);
    let zero_result = record_dex_swap(&env, &zero_record);
    assert!(zero_result.is_err());

    // Maximum i128 amount must be rejected with an error, not a panic.
    let max_record = make_record(&env, &caller, i128::MAX);
    let max_result = record_dex_swap(&env, &max_record);
    assert!(max_result.is_err());
}