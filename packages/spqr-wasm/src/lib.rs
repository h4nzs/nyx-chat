// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

//! WASM wrapper for the `spqr` crate (SparsePostQuantumRatchet, AGPL-3.0, pin
//! `3a69df8f0117`).
//!
//! Why **raw wasm with no `wasm-bindgen`/`wasm-pack`**:
//!
//!   - the toolchain is only `cargo` + the `wasm32-unknown-unknown` target (no extra
//!     `wasm-bindgen` step, no NPM dependency);
//!   - the ABI is deliberately primitive (scratch buffer + result codes), so the
//!     module cannot "leak" into JS through bindings we do not inspect;
//!   - **the host injects entropy**: `getrandom` is pointed at the `custom` backend and
//!     filled from a buffer the client sends (in production `crypto.getRandomValues`).
//!     There is no `__wbg_getRandomValues` and no JS glue to trust.
//!
//! ABI contract (every `i32` is a result code, 0 = success):
//!
//! | Export | Meaning |
//! |---|---|
//! | `spqr_in_ptr()` / `spqr_out_ptr()` / `spqr_out_len()` | scratch buffer addresses |
//! | `spqr_seed_entropy(len)` | fill the entropy buffer from the input scratch |
//! | `spqr_empty_state()` | write an empty state to the output (for comparison) |
//! | `spqr_current_version(len)` | 0 = V0, 1 = V1, 100 = still negotiating |
//! | `spqr_initial_state(auth_key_len, direction, version, min_version)` | initial state |
//! | `spqr_send(state_len, entropy_len)` | framed `{state, msg, key}` |
//! | `spqr_recv(state_len, msg_len)` | framed `{state, key}` |
//!
//! `spqr_send` output framing: `u32 state_len | state | u32 msg_len | msg | u8 key_present | u32 key_len | key`.
//! `spqr_recv` output framing: `u32 state_len | state | u8 key_present | u32 key_len | key`.

use std::cell::RefCell;

use spqr::{ChainParams, Direction, Params, Version};

/// Scratch buffer size in bytes. A serialized SPQR state and a framed message are
/// small (KB); 256 KiB leaves far more room than one operation needs.
const SCRATCH: usize = 256 * 1024;

/// Upper bound on the entropy the host may inject (bytes).
const MAX_ENTROPY: usize = 4096;

const OK: i32 = 0;
const ERR_CRATE: i32 = 1;
const ERR_ARGS: i32 = 3;
const ERR_ENTROPY: i32 = 4;

const VERSION_STATUS: i32 = 100;

struct Scratch {
    input: Vec<u8>,
    output: Vec<u8>,
    out_len: usize,
    entropy: Vec<u8>,
    entropy_cursor: usize,
}

thread_local! {
    static SCRATCH_STATE: RefCell<Scratch> = RefCell::new(Scratch {
        input: vec![0u8; SCRATCH],
        output: vec![0u8; SCRATCH],
        out_len: 0,
        entropy: Vec::new(),
        entropy_cursor: 0,
    });
}

/// Custom `getrandom` backend: fills from the buffer the host injects.
fn custom_entropy(dest: &mut [u8]) -> Result<(), getrandom::Error> {
    SCRATCH_STATE.with(|cell| {
        let mut state = cell.borrow_mut();
        let available = state.entropy.len().saturating_sub(state.entropy_cursor);
        if available < dest.len() {
            return Err(getrandom::Error::new_custom(ERR_ENTROPY as u16));
        }
        let start = state.entropy_cursor;
        dest.copy_from_slice(&state.entropy[start..start + dest.len()]);
        state.entropy_cursor += dest.len();
        Ok(())
    })
}

/// Entry point of the `getrandom` backend (cfg `getrandom_backend="custom"`). It must
/// be defined **once** in the root crate — here, so there is no JS/wasm-bindgen import
/// at all.
///
/// # Safety
/// Called by `getrandom`; `dest`/`len` come from the runtime and must be valid.
#[no_mangle]
unsafe extern "Rust" fn __getrandom_v03_custom(
    dest: *mut u8,
    len: usize,
) -> Result<(), getrandom::Error> {
    if dest.is_null() {
        return Err(getrandom::Error::new_custom(ERR_ARGS as u16));
    }
    // The buffer from getrandom may be uninitialised; every byte is written (or Err is
    // returned without writing), so no uninitialised byte is ever read.
    let slice = unsafe { std::slice::from_raw_parts_mut(dest, len) };
    custom_entropy(slice)
}

fn write_output(bytes: &[u8]) -> i32 {
    SCRATCH_STATE.with(|cell| {
        let mut state = cell.borrow_mut();
        if bytes.len() > SCRATCH {
            return ERR_ARGS;
        }
        state.output[..bytes.len()].copy_from_slice(bytes);
        state.out_len = bytes.len();
        OK
    })
}

fn read_input(length: usize) -> Option<Vec<u8>> {
    if length > SCRATCH {
        return None;
    }
    SCRATCH_STATE.with(|cell| Some(cell.borrow().input[..length].to_vec()))
}

fn push_u32(out: &mut Vec<u8>, value: usize) {
    out.extend_from_slice(&(value as u32).to_be_bytes());
}

/// Input scratch address (the host writes input data here).
#[no_mangle]
pub extern "C" fn spqr_in_ptr() -> u32 {
    SCRATCH_STATE.with(|cell| cell.borrow().input.as_ptr() as u32)
}

/// Output scratch address (the host reads the result here).
#[no_mangle]
pub extern "C" fn spqr_out_ptr() -> u32 {
    SCRATCH_STATE.with(|cell| cell.borrow().output.as_ptr() as u32)
}

/// Length of the last result in bytes — 0 means the last operation wrote nothing.
#[no_mangle]
pub extern "C" fn spqr_out_len() -> u32 {
    SCRATCH_STATE.with(|cell| cell.borrow().out_len as u32)
}

/// Fill the entropy buffer from the input scratch (the host calls this before a random
/// operation).
#[no_mangle]
pub extern "C" fn spqr_seed_entropy(length: u32) -> i32 {
    let length = length as usize;
    if length == 0 || length > MAX_ENTROPY {
        return ERR_ARGS;
    }
    let Some(bytes) = read_input(length) else {
        return ERR_ARGS;
    };
    SCRATCH_STATE.with(|cell| {
        let mut state = cell.borrow_mut();
        state.entropy = bytes;
        state.entropy_cursor = 0;
        OK
    })
}

/// The empty state (reference for comparisons and tests).
#[no_mangle]
pub extern "C" fn spqr_empty_state() -> i32 {
    let state = spqr::empty_state();
    write_output(&state)
}

/// Ratchet protocol version of the state: 0 = V0, 1 = V1, 100 = still negotiating.
#[no_mangle]
pub extern "C" fn spqr_current_version(state_len: u32) -> i32 {
    let Some(state) = read_input(state_len as usize) else {
        return ERR_ARGS;
    };
    match spqr::current_version(&state) {
        Ok(spqr::CurrentVersion::NegotiationComplete(version)) => {
            let code = match version {
                Version::V0 => 0u32,
                Version::V1 => 1u32,
            };
            write_output(&code.to_be_bytes())
        }
        Ok(spqr::CurrentVersion::StillNegotiating { .. }) => {
            write_output(&(VERSION_STATUS as u32).to_be_bytes())
        }
        Err(_) => ERR_CRATE,
    }
}

fn direction_from_code(code: u32) -> Option<Direction> {
    match code {
        0 => Some(Direction::A2B),
        1 => Some(Direction::B2A),
        _ => None,
    }
}

fn version_from_code(code: u32) -> Option<Version> {
    match code {
        0 => Some(Version::V0),
        1 => Some(Version::V1),
        _ => None,
    }
}

/// Initial state: `auth_key` is read from the start of the input scratch
/// (`auth_key_len` bytes).
#[no_mangle]
pub extern "C" fn spqr_initial_state(
    auth_key_len: u32,
    direction: u32,
    version: u32,
    min_version: u32,
) -> i32 {
    let Some(auth_key) = read_input(auth_key_len as usize) else {
        return ERR_ARGS;
    };
    let (Some(direction), Some(version), Some(min_version)) = (
        direction_from_code(direction),
        version_from_code(version),
        version_from_code(min_version),
    ) else {
        return ERR_ARGS;
    };

    let params = Params {
        direction,
        version,
        min_version,
        auth_key: &auth_key,
        chain_params: ChainParams::default(),
    };

    match spqr::initial_state(params) {
        Ok(state) => write_output(&state),
        Err(_) => ERR_CRATE,
    }
}

/// `send`: `state` sits at the start of the input scratch (`state_len` bytes).
#[no_mangle]
pub extern "C" fn spqr_send(state_len: u32, entropy_len: u32) -> i32 {
    let Some(state) = read_input(state_len as usize) else {
        return ERR_ARGS;
    };
    if entropy_len == 0 || entropy_len as usize > MAX_ENTROPY {
        return ERR_ARGS;
    }
    // Entropy must be injected first through `spqr_seed_entropy`.
    let has_entropy = SCRATCH_STATE.with(|cell| !cell.borrow().entropy.is_empty());
    if !has_entropy {
        return ERR_ENTROPY;
    }

    let mut rng = OsRngShim { exhausted: false };
    match spqr::send(&state, &mut rng) {
        Ok(send) if !rng.exhausted => {
            let mut out = Vec::with_capacity(state.len() + send.msg.len() + 32);
            push_u32(&mut out, send.state.len());
            out.extend_from_slice(&send.state);
            push_u32(&mut out, send.msg.len());
            out.extend_from_slice(&send.msg);
            match &send.key {
                Some(key) => {
                    out.push(1);
                    push_u32(&mut out, key.len());
                    out.extend_from_slice(key);
                }
                None => {
                    out.push(0);
                    push_u32(&mut out, 0);
                }
            }
            write_output(&out)
        }
        Ok(_) => ERR_ENTROPY,
        Err(_) => ERR_CRATE,
    }
}

/// `recv`: `state` at the start of the input scratch, then `msg` after it.
#[no_mangle]
pub extern "C" fn spqr_recv(state_len: u32, msg_len: u32) -> i32 {
    let total = (state_len as usize).saturating_add(msg_len as usize);
    let Some(bytes) = read_input(total) else {
        return ERR_ARGS;
    };
    // `SerializedState`/`SerializedMessage` are `Vec<u8>` in the original crate, so the
    // slices are copied into a Vec (not borrowed from the scratch).
    let state = bytes[..state_len as usize].to_vec();
    let msg = bytes[state_len as usize..].to_vec();

    match spqr::recv(&state, &msg) {
        Ok(recv) => {
            let mut out = Vec::with_capacity(recv.state.len() + 16);
            push_u32(&mut out, recv.state.len());
            out.extend_from_slice(&recv.state);
            match &recv.key {
                Some(key) => {
                    out.push(1);
                    push_u32(&mut out, key.len());
                    out.extend_from_slice(key);
                }
                None => {
                    out.push(0);
                    push_u32(&mut out, 0);
                }
            }
            write_output(&out)
        }
        Err(_) => ERR_CRATE,
    }
}

/// RNG that draws every byte from the host entropy buffer (see `custom_entropy`), so it
/// is deterministic and auditable from the client side.
struct OsRngShim {
    exhausted: bool,
}

impl rand::RngCore for OsRngShim {
    fn next_u32(&mut self) -> u32 {
        let mut buf = [0u8; 4];
        self.fill_bytes(&mut buf);
        u32::from_be_bytes(buf)
    }

    fn next_u64(&mut self) -> u64 {
        let mut buf = [0u8; 8];
        self.fill_bytes(&mut buf);
        u64::from_be_bytes(buf)
    }

    fn fill_bytes(&mut self, dest: &mut [u8]) {
        // A WASM trap is worse than a status code: mark exhaustion, discard the result
        // in spqr_send, and let the host treat it as ERR_ENTROPY.
        if getrandom::fill(dest).is_err() {
            self.exhausted = true;
            dest.fill(0);
        }
    }
}

impl rand::CryptoRng for OsRngShim {}
