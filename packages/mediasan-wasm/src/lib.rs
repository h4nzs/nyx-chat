// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

//! Raw WASM wrapper for the vendored `mp4san` and `webpsan` crates
//! (MIT, pin `ccc2bec881a730981886b144a9660b303126c6f3`, NOTICE §5).
//!
//! Why raw wasm with no `wasm-bindgen`/`wasm-pack`: the ABI is only a scratch
//! buffer plus numeric result codes, and the module has zero imports.
//!
//! ABI contract (every `i32` is a result code, 0 = success):
//!
//! | Export | Meaning |
//! |---|---|
//! | `mediasan_reserve(len)` | size the input scratch buffer to `len` bytes |
//! | `mediasan_input_ptr()` | address of the input scratch buffer |
//! | `mediasan_mp4_sanitize(len)` | validate and normalize an MP4 input |
//! | `mediasan_webp_validate(len)` | validate a WebP input |
//! | `mediasan_out_ptr()` / `mediasan_out_len()` | sanitized metadata bytes |
//! | `mediasan_has_metadata()` | 1 when `out` holds rewritten metadata |
//! | `mediasan_data_offset()` / `mediasan_data_len()` | media data span in input |
//!
//! When `mediasan_has_metadata()` is 0, the input does not need a metadata
//! rewrite: the client keeps it as is after validation. When it is 1, the
//! client concatenates `out` with `input[data_offset .. data_offset + data_len]`.

use std::cell::RefCell;
use std::io::Cursor;

const MAX_INPUT: usize = 512 * 1024 * 1024;
const MAX_METADATA: u64 = 64 * 1024 * 1024;

const OK: i32 = 0;
const ERR_CRATE: i32 = 1;
const ERR_ARGS: i32 = 3;

#[derive(Default)]
struct State {
    input: Vec<u8>,
    output: Vec<u8>,
    data_offset: u32,
    data_len: u32,
    has_metadata: bool,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::default());
}

#[no_mangle]
pub extern "C" fn mediasan_reserve(len: usize) -> i32 {
    if len == 0 || len > MAX_INPUT {
        return ERR_ARGS;
    }
    STATE.with(|cell| {
        let mut state = cell.borrow_mut();
        state.input.resize(len, 0);
        state.output.clear();
        state.has_metadata = false;
        state.data_offset = 0;
        state.data_len = 0;
        OK
    })
}

#[no_mangle]
pub extern "C" fn mediasan_input_ptr() -> *const u8 {
    STATE.with(|cell| cell.borrow().input.as_ptr())
}

#[no_mangle]
pub extern "C" fn mediasan_out_ptr() -> *const u8 {
    STATE.with(|cell| cell.borrow().output.as_ptr())
}

#[no_mangle]
pub extern "C" fn mediasan_out_len() -> u32 {
    STATE.with(|cell| cell.borrow().output.len() as u32)
}

#[no_mangle]
pub extern "C" fn mediasan_has_metadata() -> i32 {
    STATE.with(|cell| if cell.borrow().has_metadata { 1 } else { 0 })
}

#[no_mangle]
pub extern "C" fn mediasan_data_offset() -> u32 {
    STATE.with(|cell| cell.borrow().data_offset)
}

#[no_mangle]
pub extern "C" fn mediasan_data_len() -> u32 {
    STATE.with(|cell| cell.borrow().data_len)
}

#[no_mangle]
pub extern "C" fn mediasan_mp4_sanitize(len: usize) -> i32 {
    STATE.with(|cell| {
        let mut state = cell.borrow_mut();
        if len == 0 || len > state.input.len() {
            return ERR_ARGS;
        }
        let config = mp4san::Config::builder()
            .max_metadata_size(MAX_METADATA)
            .build();
        match mp4san::sanitize_with_config(Cursor::new(&state.input[..len]), config) {
            Ok(sanitized) => {
                let Ok(offset) = u32::try_from(sanitized.data.offset) else {
                    return ERR_CRATE;
                };
                let Ok(data_len) = u32::try_from(sanitized.data.len) else {
                    return ERR_CRATE;
                };
                match sanitized.metadata {
                    Some(metadata) => {
                        state.output = metadata;
                        state.has_metadata = true;
                    }
                    None => {
                        state.output.clear();
                        state.has_metadata = false;
                    }
                }
                state.data_offset = offset;
                state.data_len = data_len;
                OK
            }
            Err(_) => ERR_CRATE,
        }
    })
}

#[no_mangle]
pub extern "C" fn mediasan_webp_validate(len: usize) -> i32 {
    STATE.with(|cell| {
        let state = cell.borrow();
        if len == 0 || len > state.input.len() {
            return ERR_ARGS;
        }
        match webpsan::sanitize(Cursor::new(&state.input[..len])) {
            Ok(()) => OK,
            Err(_) => ERR_CRATE,
        }
    })
}
