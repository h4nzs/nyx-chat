// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

use serde::{Deserialize, Serialize};
use std::collections::HashSet;

// Wire opcodes; keep in sync with packages/shared/src/transport.ts.
pub const HELLO_OPCODE: u8 = 0x0B;
pub const CHAFF_OPCODE: u8 = 0x00;
pub const HANDSHAKE_OPCODE: u8 = 0x0A;
pub const ACK_OPCODE: u8 = 0x06;
pub const KICK_OPCODE: u8 = 0x07;
pub const KEY_SYNC_OPCODE: u8 = 0x02;
pub const MAILBOX_WAKE_CHANNEL: &str = "nyx:mailbox-wake";
pub const MAX_MAILBOX_WAKE_TAGS: usize = 256;
// An empty user_ids list falls back to user_id; it must never become a broadcast.
pub fn downstream_user_ids(user_id: &str, user_ids: Option<&[String]>) -> Vec<String> {
    let mut ids: Vec<&str> = match user_ids {
        Some(list) => {
            let mut seen = HashSet::new();
            list.iter()
                .map(String::as_str)
                .filter(|id| !id.is_empty() && seen.insert(*id))
                .collect()
        }
        None => vec![user_id],
    };
    if ids.is_empty() && !user_id.is_empty() {
        ids = vec![user_id];
    }

    ids.into_iter()
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .collect()
}

pub const TRANSPORT_PROTOCOL_VERSION: u32 = 1;
// SERVER_CAPABILITIES is the single source for both relays: removing a capability disables the feature.
pub const SERVER_CAPABILITIES: [&str; 4] =
    ["hello-v1", "spqr-ratchet", "pq-v2", "receipt-batches-v1"];
pub const HELLO_MAX_CAPS: usize = 32;
pub const HELLO_MAX_CAP_LENGTH: usize = 64;
pub const HELLO_MAX_VERSION: u32 = 65535;
// Hard payload cap for bidi and handshake frames.
pub const FRAME_HEADER_BYTES: usize = 5;
pub const MAX_BIDI_PAYLOAD_BYTES: usize = 32768;

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct TransportHello {
    pub v: u32,
    pub caps: Vec<String>,
}

pub fn parse_transport_hello(raw: &[u8]) -> Option<TransportHello> {
    if raw.is_empty() || raw.len() > 4096 {
        return None;
    }
    let text = std::str::from_utf8(raw).ok()?;
    let parsed: TransportHello = serde_json::from_str(text).ok()?;
    if parsed.v < 1 || parsed.v > HELLO_MAX_VERSION {
        return None;
    }
    if parsed.caps.len() > HELLO_MAX_CAPS {
        return None;
    }
    if parsed
        .caps
        .iter()
        .any(|c| c.is_empty() || c.len() > HELLO_MAX_CAP_LENGTH)
    {
        return None;
    }
    Some(parsed)
}

pub fn negotiate_capabilities(client: &[String], server: &[&str]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for cap in client {
        if server.contains(&cap.as_str()) && !out.contains(cap) {
            out.push(cap.clone());
        }
    }
    out
}

// The reply is a HELLO frame (0x0B), not an ACK: 0x06 is the client's message ACK.
pub fn hello_reply_frame(payload: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(FRAME_HEADER_BYTES + payload.len());
    frame.push(HELLO_OPCODE);
    frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    frame.extend_from_slice(payload);
    frame
}

pub fn is_mailbox_tag(tag: &str) -> bool {
    tag.len() == 43
        && tag
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[derive(Debug, PartialEq, Eq)]
pub enum MailboxSubscribeParse {
    NotSubscribe,
    Valid(Vec<String>),
    Invalid,
}

pub fn parse_mailbox_subscribe(payload: &[u8]) -> MailboxSubscribeParse {
    #[derive(Deserialize)]
    struct KeySyncEnvelope {
        event: Option<String>,
        data: Option<serde_json::Value>,
    }
    let Ok(envelope) = serde_json::from_slice::<KeySyncEnvelope>(payload) else {
        return MailboxSubscribeParse::NotSubscribe;
    };
    if envelope.event.as_deref() != Some("mailbox:subscribe") {
        return MailboxSubscribeParse::NotSubscribe;
    }
    let Some(data) = envelope.data else {
        return MailboxSubscribeParse::Invalid;
    };
    let Some(raw_tags) = data.get("tags").and_then(|value| value.as_array()) else {
        return MailboxSubscribeParse::Invalid;
    };
    if raw_tags.len() > MAX_MAILBOX_WAKE_TAGS {
        return MailboxSubscribeParse::Invalid;
    }
    let mut tags = Vec::with_capacity(raw_tags.len());
    for item in raw_tags {
        let Some(tag) = item.as_str() else {
            return MailboxSubscribeParse::Invalid;
        };
        if !is_mailbox_tag(tag) {
            return MailboxSubscribeParse::Invalid;
        }
        if !tags.iter().any(|existing| existing == tag) {
            tags.push(tag.to_string());
        }
    }
    MailboxSubscribeParse::Valid(tags)
}

pub fn parse_mailbox_wake(message: &str) -> Option<Vec<String>> {
    #[derive(Deserialize)]
    struct WakeMessage {
        tags: Vec<String>,
    }
    let parsed: WakeMessage = serde_json::from_str(message).ok()?;
    let mut tags = Vec::new();
    for tag in parsed.tags {
        if !is_mailbox_tag(&tag) {
            continue;
        }
        if !tags.contains(&tag) {
            tags.push(tag);
        }
    }
    if tags.is_empty() {
        None
    } else {
        Some(tags)
    }
}

// Written to a uni stream before close(); the shape is a client wire contract.
pub fn kick_frame(payload: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(FRAME_HEADER_BYTES + payload.len());
    frame.push(KICK_OPCODE);
    frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    frame.extend_from_slice(payload);
    frame
}

pub fn hello_reply_payload(client_caps: &[String]) -> Vec<u8> {
    let reply = TransportHello {
        v: TRANSPORT_PROTOCOL_VERSION,
        caps: negotiate_capabilities(client_caps, &SERVER_CAPABILITIES),
    };
    serde_json::to_vec(&reply).unwrap_or_else(|_| b"{\"v\":1,\"caps\":[]}".to_vec())
}

pub fn mailbox_wake_payload() -> Vec<u8> {
    br#"{"event":"mailbox:wake","data":{}}"#.to_vec()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InboundHeader {
    Chaff,
    TooLarge,
    Hello,
    Message,
}

// CHAFF is checked first (cheapest), then size, then HELLO.
pub fn classify_inbound(op_code: u8, length: usize, max_payload: usize) -> InboundHeader {
    if op_code == CHAFF_OPCODE {
        return InboundHeader::Chaff;
    }
    if length > max_payload {
        return InboundHeader::TooLarge;
    }
    if op_code == HELLO_OPCODE {
        return InboundHeader::Hello;
    }
    InboundHeader::Message
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InboundFrame<'a> {
    Incomplete,
    Chaff,
    TooLarge,
    Truncated,
    Hello(&'a [u8]),
    Forward { op_code: u8, payload: &'a [u8] },
}

impl<'a> InboundFrame<'a> {
    pub fn forward_payload(self) -> Option<(u8, &'a [u8])> {
        match self {
            InboundFrame::Forward { op_code, payload } => Some((op_code, payload)),
            _ => None,
        }
    }
}

// Second implementation for differential fuzzing; it must not reuse classify_inbound.
pub fn reference_forward(buf: &[u8], max_payload: usize) -> Option<(u8, Vec<u8>)> {
    if buf.len() < FRAME_HEADER_BYTES {
        return None;
    }
    let op_code = buf[0];
    if op_code == CHAFF_OPCODE {
        return None;
    }
    let length = u32::from_be_bytes([buf[1], buf[2], buf[3], buf[4]]) as usize;
    if length > max_payload {
        return None;
    }
    if op_code == HELLO_OPCODE {
        return None;
    }
    let end = FRAME_HEADER_BYTES.checked_add(length)?;
    if buf.len() < end {
        return None;
    }
    Some((op_code, buf[FRAME_HEADER_BYTES..end].to_vec()))
}

pub fn parse_inbound_frame(buf: &[u8], max_payload: usize) -> InboundFrame<'_> {
    if buf.len() < FRAME_HEADER_BYTES {
        return InboundFrame::Incomplete;
    }
    let op_code = buf[0];
    let length = u32::from_be_bytes([buf[1], buf[2], buf[3], buf[4]]) as usize;

    match classify_inbound(op_code, length, max_payload) {
        InboundHeader::Chaff => return InboundFrame::Chaff,
        InboundHeader::TooLarge => return InboundFrame::TooLarge,
        InboundHeader::Hello | InboundHeader::Message => {}
    }

    // checked_add: a 32-bit overflow would mean the frame can never complete.
    let end = match FRAME_HEADER_BYTES.checked_add(length) {
        Some(end) => end,
        None => return InboundFrame::Truncated,
    };
    if buf.len() < end {
        return InboundFrame::Truncated;
    }
    let payload = &buf[FRAME_HEADER_BYTES..end];
    if op_code == HELLO_OPCODE {
        InboundFrame::Hello(payload)
    } else {
        InboundFrame::Forward { op_code, payload }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(op_code: u8, payload: &[u8]) -> Vec<u8> {
        let mut out = vec![op_code];
        out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        out.extend_from_slice(payload);
        out
    }

    #[test]
    fn mailbox_subscribe_parses_valid_and_rejects_malformed_payloads() {
        let tag_a = "A".repeat(43);
        let tag_b = "B".repeat(43);
        let payload = format!(
            r#"{{"event":"mailbox:subscribe","data":{{"tags":["{tag_a}","{tag_a}","{tag_b}"]}}}}"#
        );
        assert_eq!(
            parse_mailbox_subscribe(payload.as_bytes()),
            MailboxSubscribeParse::Valid(vec![tag_a.clone(), tag_b.clone()])
        );
        assert_eq!(
            parse_mailbox_subscribe(br#"{"event":"session:request_key","data":{}}"#),
            MailboxSubscribeParse::NotSubscribe
        );
        assert_eq!(
            parse_mailbox_subscribe(br#"{"event":"mailbox:subscribe","data":{"tags":["short"]}}"#),
            MailboxSubscribeParse::Invalid
        );
        let many = format!(
            r#"{{"event":"mailbox:subscribe","data":{{"tags":[{}]}}}}"#,
            vec![format!("\"{}\"", "C".repeat(43)); MAX_MAILBOX_WAKE_TAGS + 1].join(",")
        );
        assert_eq!(
            parse_mailbox_subscribe(many.as_bytes()),
            MailboxSubscribeParse::Invalid
        );
    }

    #[test]
    fn mailbox_wake_message_filters_tags_and_payload_shape_is_stable() {
        let tag = "A".repeat(43);
        let parsed =
            parse_mailbox_wake(&format!(r#"{{"tags":["{tag}","short","{tag}"]}}"#)).unwrap();
        assert_eq!(parsed, vec![tag]);
        assert!(parse_mailbox_wake(r#"{"tags":[]}"#).is_none());
        let payload = mailbox_wake_payload();
        let value: serde_json::Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(value["event"], "mailbox:wake");
    }

    #[test]
    fn parse_transport_hello_accepts_valid_payload() {
        let hello = parse_transport_hello(br#"{"v":1,"caps":["hello-v1","kt-lite"]}"#).unwrap();
        assert_eq!(hello.v, 1);
        assert_eq!(
            hello.caps,
            vec!["hello-v1".to_string(), "kt-lite".to_string()]
        );
    }

    #[test]
    fn parse_transport_hello_rejects_malformed_payload() {
        assert!(parse_transport_hello(b"").is_none(), "empty");
        assert!(parse_transport_hello(b"not-json").is_none(), "not JSON");
        assert!(
            parse_transport_hello(br#"[1,2,3]"#).is_none(),
            "array, not object"
        );
        assert!(
            parse_transport_hello(br#"{"v":0,"caps":[]}"#).is_none(),
            "version 0"
        );
        assert!(
            parse_transport_hello(br#"{"v":70000,"caps":[]}"#).is_none(),
            "version out of range"
        );
        assert!(
            parse_transport_hello(br#"{"v":"1","caps":[]}"#).is_none(),
            "version is not a number"
        );
        assert!(
            parse_transport_hello(br#"{"v":1,"caps":"hello"}"#).is_none(),
            "caps not an array"
        );
        assert!(
            parse_transport_hello(br#"{"v":1,"caps":[""]}"#).is_none(),
            "empty cap"
        );
        let long_cap = format!(
            r#"{{"v":1,"caps":["{}"]}}"#,
            "a".repeat(HELLO_MAX_CAP_LENGTH + 1)
        );
        assert!(
            parse_transport_hello(long_cap.as_bytes()).is_none(),
            "cap > limit"
        );
        let many: Vec<String> = (0..HELLO_MAX_CAPS + 1)
            .map(|i| format!("\"c{i}\""))
            .collect();
        let many_payload = format!(r#"{{"v":1,"caps":[{}]}}"#, many.join(","));
        assert!(
            parse_transport_hello(many_payload.as_bytes()).is_none(),
            "caps > limit"
        );
        let huge = vec![b' '; 4097];
        assert!(parse_transport_hello(&huge).is_none(), "payload > limit");
    }

    #[test]
    fn negotiate_capabilities_returns_intersection_in_client_order() {
        let client = vec![
            "kt-lite".to_string(),
            "hello-v1".to_string(),
            "experimental".to_string(),
        ];
        assert_eq!(
            negotiate_capabilities(&client, &SERVER_CAPABILITIES),
            vec!["hello-v1".to_string()]
        );
        assert!(negotiate_capabilities(&client, &SERVER_CAPABILITIES)
            .iter()
            .all(|c| c != "experimental"));
        let dup = vec!["hello-v1".to_string(), "hello-v1".to_string()];
        assert_eq!(negotiate_capabilities(&dup, &SERVER_CAPABILITIES).len(), 1);
    }

    #[test]
    fn server_advertises_spqr_ratchet_as_deployment_switch() {
        let modern = vec!["hello-v1".to_string(), "spqr-ratchet".to_string()];
        assert_eq!(
            negotiate_capabilities(&modern, &SERVER_CAPABILITIES),
            vec!["hello-v1".to_string(), "spqr-ratchet".to_string()]
        );
        let legacy = vec!["hello-v1".to_string()];
        assert_eq!(
            negotiate_capabilities(&legacy, &SERVER_CAPABILITIES),
            vec!["hello-v1".to_string()]
        );
        let payload = hello_reply_payload(&modern);
        let parsed = parse_transport_hello(&payload).expect("valid HELLO reply");
        assert!(parsed.caps.iter().any(|c| c == "spqr-ratchet"));
    }

    #[test]
    fn hello_reply_frame_shape_and_opcode() {
        let payload = hello_reply_payload(&["hello-v1".to_string()]);
        let frame_out = hello_reply_frame(&payload);
        assert_eq!(
            frame_out[0], HELLO_OPCODE,
            "reply uses the HELLO opcode, not ACK"
        );
        let len =
            u32::from_be_bytes([frame_out[1], frame_out[2], frame_out[3], frame_out[4]]) as usize;
        assert_eq!(len, payload.len());
        assert_eq!(&frame_out[5..], payload.as_slice());
        let parsed = parse_transport_hello(&frame_out[5..]).unwrap();
        assert_eq!(parsed.v, TRANSPORT_PROTOCOL_VERSION);
        assert_eq!(parsed.caps, vec!["hello-v1".to_string()]);
    }

    #[test]
    fn kick_frame_shape_is_wire_contract() {
        let payload = br#"{"reason":"revoked"}"#;
        let frame = kick_frame(payload);
        assert_eq!(frame[0], KICK_OPCODE);
        let len = u32::from_be_bytes([frame[1], frame[2], frame[3], frame[4]]) as usize;
        assert_eq!(len, payload.len());
        assert_eq!(&frame[FRAME_HEADER_BYTES..], payload.as_slice());
        assert_eq!(FRAME_HEADER_BYTES + payload.len(), frame.len());
        assert_eq!(kick_frame(&[]).len(), FRAME_HEADER_BYTES);
    }

    #[test]
    fn classify_orders_chaff_before_size_and_hello() {
        assert_eq!(
            classify_inbound(CHAFF_OPCODE, usize::MAX, 4096),
            InboundHeader::Chaff
        );
        assert_eq!(
            classify_inbound(HELLO_OPCODE, 4097, 4096),
            InboundHeader::TooLarge
        );
        assert_eq!(
            classify_inbound(HELLO_OPCODE, 4096, 4096),
            InboundHeader::Hello
        );
        assert_eq!(
            classify_inbound(HANDSHAKE_OPCODE, 0, 4096),
            InboundHeader::Message
        );
        assert_eq!(
            classify_inbound(0x11, u32::MAX as usize, usize::MAX),
            InboundHeader::Message
        );
    }

    #[test]
    fn parse_inbound_frame_covers_every_outcome() {
        assert_eq!(
            parse_inbound_frame(&[], usize::MAX),
            InboundFrame::Incomplete
        );
        assert_eq!(
            parse_inbound_frame(&[0x11, 0, 0], usize::MAX),
            InboundFrame::Incomplete
        );
        assert_eq!(
            parse_inbound_frame(&[CHAFF_OPCODE, 0, 0, 0, 0], usize::MAX),
            InboundFrame::Chaff
        );
        assert_eq!(
            parse_inbound_frame(&[CHAFF_OPCODE, 0, 0, 1, 0], usize::MAX),
            InboundFrame::Chaff
        );
        assert_eq!(
            parse_inbound_frame(&frame(0x11, b"abc"), 2),
            InboundFrame::TooLarge
        );
        assert_eq!(
            parse_inbound_frame(&frame(0x11, b"abc")[..6], usize::MAX),
            InboundFrame::Truncated
        );
        assert_eq!(
            parse_inbound_frame(&frame(HANDSHAKE_OPCODE, b"hi"), usize::MAX),
            InboundFrame::Forward {
                op_code: HANDSHAKE_OPCODE,
                payload: b"hi"
            }
        );
        assert_eq!(
            parse_inbound_frame(&frame(HELLO_OPCODE, b"{}"), usize::MAX),
            InboundFrame::Hello(b"{}")
        );
        assert_eq!(
            parse_inbound_frame(&[0x11, 0xff, 0xff, 0xff, 0xff], usize::MAX),
            InboundFrame::Truncated
        );
        assert_eq!(
            parse_inbound_frame(&frame(ACK_OPCODE, b""), usize::MAX),
            InboundFrame::Forward {
                op_code: ACK_OPCODE,
                payload: b""
            }
        );
    }

    #[test]
    fn downstream_ids_cover_legacy_broadcast_and_multicast() {
        assert_eq!(downstream_user_ids("u1", None), vec!["u1".to_string()]);
        let ids = vec![
            "u1".to_string(),
            "u2".to_string(),
            "u1".to_string(),
            "".to_string(),
        ];
        assert_eq!(
            downstream_user_ids("ignored", Some(&ids)),
            vec!["u1".to_string(), "u2".to_string()]
        );
        assert_eq!(
            downstream_user_ids("u1", Some(&[])),
            vec!["u1".to_string()],
            "an empty list must fall back to user_id, not an empty broadcast"
        );
        assert!(downstream_user_ids("", Some(&[])).is_empty());
    }

    #[test]
    fn forward_payload_only_for_message_frames() {
        let buffer = frame(0x11, b"payload");
        let parsed = parse_inbound_frame(&buffer, usize::MAX);
        assert_eq!(
            parsed.forward_payload(),
            Some((0x11, b"payload".as_slice()))
        );
        assert_eq!(
            parse_inbound_frame(&buffer[..1], usize::MAX).forward_payload(),
            None
        );
        assert_eq!(
            parse_inbound_frame(&frame(HELLO_OPCODE, b"{}"), usize::MAX).forward_payload(),
            None
        );
        assert_eq!(
            parse_inbound_frame(&frame(CHAFF_OPCODE, b"x"), usize::MAX).forward_payload(),
            None
        );
    }
}
