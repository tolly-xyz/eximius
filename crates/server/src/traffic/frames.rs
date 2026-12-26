//! Passive decoders for byte events from NetLog. Frames and messages may span
//! log records, and compression history belongs to one direction of one socket.
use super::LIMIT;
use anyhow::{Result, bail, ensure};
use flate2::{Decompress, FlushDecompress};
#[derive(Default)]
pub struct Reader {
    pending: Vec<u8>,
    message: Vec<u8>,
    kind: u8,
    packed: bool,
    decoder: Option<Decompress>,
    pub closed: bool,
}

pub struct Message {
    pub sent: bool,
    pub text: bool,
    pub data: Vec<u8>,
    pub event: Option<String>,
}

impl Reader {
    pub fn feed(&mut self, sent: bool, data: &[u8]) -> Result<Vec<Message>> {
        ensure!(
            self.pending.len() + data.len() <= LIMIT + 16,
            "frame too big"
        );
        self.pending.extend_from_slice(data);
        let mut at = 0;
        let mut messages = Vec::new();
        while !self.closed {
            let b = &self.pending[at..];
            if b.len() < 2 {
                break;
            }
            let fin = b[0] & 128 != 0;
            let compressed = b[0] & 64 != 0;
            let op = b[0] & 15;
            ensure!(
                b[0] & 48 == 0 && (b[1] & 128 != 0) == sent,
                "invalid WebSocket header"
            );
            let (mut start, len) = match b[1] & 127 {
                126 => {
                    if b.len() < 4 {
                        break;
                    }
                    (4, u16::from_be_bytes(b[2..4].try_into()?) as usize)
                }
                127 => {
                    if b.len() < 10 {
                        break;
                    }
                    (
                        10,
                        usize::try_from(u64::from_be_bytes(b[2..10].try_into()?))?,
                    )
                }
                n => (2, n as usize),
            };
            ensure!(len <= LIMIT, "frame too big");
            if sent {
                start += 4
            }
            if b.len() < start + len {
                break;
            }
            at += start + len;
            match op {
                8 => {
                    self.closed = true;
                    break;
                }
                9 | 10 => continue,
                1 | 2 if self.kind == 0 => {
                    self.kind = op;
                    self.packed = compressed;
                }
                0 if self.kind != 0 && !compressed => {}
                _ => bail!("invalid WebSocket opcode"),
            }
            ensure!(self.message.len() + len <= LIMIT, "message too big");
            for (i, &byte) in b[start..start + len].iter().enumerate() {
                self.message.push(if sent {
                    byte ^ b[start - 4 + i % 4]
                } else {
                    byte
                })
            }
            if fin {
                let mut data = std::mem::take(&mut self.message);
                if self.packed {
                    data.extend_from_slice(&[0, 0, 255, 255]);
                    let decoder = self.decoder.get_or_insert_with(|| Decompress::new(false));
                    let mut remaining = data.as_slice();
                    let mut unpacked = Vec::new();
                    loop {
                        let mut tmp = [0; 16384];
                        let (input, output) = (decoder.total_in(), decoder.total_out());
                        decoder.decompress(remaining, &mut tmp, FlushDecompress::Sync)?;
                        let n = (decoder.total_out() - output) as usize;
                        remaining = &remaining[(decoder.total_in() - input) as usize..];
                        ensure!(unpacked.len() + n <= LIMIT, "message too big");
                        unpacked.extend_from_slice(&tmp[..n]);
                        if remaining.is_empty() && n < tmp.len() {
                            break;
                        }
                        ensure!(
                            decoder.total_in() != input || n != 0,
                            "invalid deflate stream"
                        );
                    }
                    data = unpacked;
                }
                messages.push(Message {
                    sent,
                    text: self.kind == 1,
                    data,
                    event: None,
                });
                self.kind = 0;
            }
        }
        self.pending.drain(..at);
        Ok(messages)
    }
}

#[derive(Default)]
pub struct Http2 {
    pub streams: std::collections::HashMap<u32, i64>,
    pending: [Vec<u8>; 2],
    preface: bool,
    server_settings: bool,
}

pub struct Frame {
    pub id: i64,
    pub bytes: Vec<u8>,
    pub end: bool,
}

impl Http2 {
    pub fn feed(&mut self, sent: bool, bytes: &[u8]) -> Result<Vec<Frame>> {
        let buf = &mut self.pending[sent as usize];
        buf.extend_from_slice(bytes);
        let mut frames = vec![];
        let mut at = 0;
        if sent && !self.preface {
            if buf.len() < 24 {
                return Ok(frames);
            }
            ensure!(
                buf.starts_with(b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"),
                "bad HTTP/2 preface"
            );
            at = 24;
            self.preface = true;
        }
        while buf.len() - at >= 9 {
            let h = &buf[at..];
            let len = u32::from_be_bytes([0, h[0], h[1], h[2]]) as usize;
            if h.len() < 9 + len {
                break;
            }
            at += 9 + len;
            let id = u32::from_be_bytes(h[5..9].try_into()?) & 0x7fff_ffff;
            let mut payload = &h[9..9 + len];
            // Only the server's first non-ACK SETTINGS matters. A session
            // without extended CONNECT cannot carry Chromium WebSockets.
            if !sent && h[3] == 4 && h[4] & 1 == 0 && !self.server_settings {
                self.server_settings = true;
                ensure!(
                    payload.as_chunks::<6>().0.contains(&[0, 8, 0, 0, 0, 1]),
                    "HTTP/2 session does not support extended CONNECT"
                );
            }
            let Some(&request) = self.streams.get(&id) else {
                continue;
            };
            if h[3] == 0 && h[4] & 8 != 0 {
                ensure!(
                    !payload.is_empty() && (payload[0] as usize) < len,
                    "bad padding"
                );
                payload = &payload[1..len - payload[0] as usize];
            }
            if matches!(h[3], 0 | 3) {
                let end = h[3] == 3 || (!sent && h[4] & 1 != 0);
                if end {
                    self.streams.remove(&id);
                }
                frames.push(Frame {
                    id: request,
                    bytes: if h[3] == 0 { payload.to_vec() } else { vec![] },
                    end,
                });
            }
        }
        buf.drain(..at);
        Ok(frames)
    }
}

pub fn events(buf: &mut Vec<u8>) -> Vec<Message> {
    let mut at = 0;
    let mut out = vec![];
    let mut i = 0;
    let mut start = 0;
    while i < buf.len() {
        if !matches!(buf[i], b'\n' | b'\r') {
            i += 1;
            continue;
        }
        let empty = i == start;
        if buf[i] == b'\r' && buf.get(i + 1) == Some(&b'\n') {
            i += 1
        }
        i += 1;
        start = i;
        if !empty {
            continue;
        }
        let text = String::from_utf8_lossy(&buf[at..i]);
        at = i;
        let mut event = "message";
        let mut data = vec![];
        for line in text.trim_start_matches('\u{feff}').split(['\r', '\n']) {
            let (key, val) = line.split_once(':').unwrap_or((line, ""));
            let val = val.strip_prefix(' ').unwrap_or(val);
            match key {
                "event" if !val.is_empty() => event = val,
                "data" => data.push(val),
                _ => {}
            }
        }
        if !data.is_empty() {
            out.push(Message {
                data: data.join("\n").into_bytes(),
                sent: false,
                text: true,
                event: Some(event.into()),
            })
        }
    }
    buf.drain(..at);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fragments_and_masking() {
        let mut r = Reader::default();
        assert!(r.feed(false, b"\x01\x02h").unwrap().is_empty());
        let msgs = r.feed(false, b"i\x89\x00\x80\x01!").unwrap();
        assert_eq!(msgs[0].data, b"hi!");
        let msgs = r.feed(true, b"\x82\x82\x01\x02\x03\x04\x01\xfd").unwrap();
        assert_eq!(msgs[0].data, [0, 255]);
        assert!(!msgs[0].text);
    }

    #[test]
    fn compressed() {
        let mut r = Reader::default();
        let m = r
            .feed(false, b"\xc1\x07\xf2\x48\xcd\xc9\xc9\x07\x00")
            .unwrap();
        assert_eq!(m[0].data, b"Hello");
    }

    #[test]
    fn sse() {
        let mut b = b": comment\r\nevent: tick\r\ndata: 1\r\ndata: 2\r\n\r\ndata: 3".to_vec();
        let msg = events(&mut b);
        assert_eq!(msg[0].event.as_deref(), Some("tick"));
        assert_eq!(msg[0].data, b"1\n2");
        assert_eq!(b, b"data: 3");
    }

    #[test]
    fn only_keep_sessions_advertising_extended_connect() {
        let mut h = Http2::default();
        let empty_settings = [0, 0, 0, 4, 0, 0, 0, 0, 0];
        assert!(h.feed(false, &empty_settings).is_err());
        let mut h = Http2::default();
        h.feed(false, &[0, 0, 6, 4, 0, 0, 0, 0, 0, 0, 8]).unwrap();
        h.feed(false, &[0, 0, 0, 1]).unwrap();
        h.feed(false, &empty_settings).unwrap();
    }

    #[test]
    fn multiplexed() {
        let mut h = Http2::default();
        h.streams.insert(3, 42);
        assert!(h.feed(false, &[0, 0, 4, 0, 9]).unwrap().is_empty());
        let f = h.feed(false, &[0, 0, 0, 3, 1, 2, 3, 0]).unwrap();
        assert_eq!(f[0].id, 42);
        assert!(f[0].end);
        assert_eq!(f[0].bytes, [2, 3]);
    }
}
