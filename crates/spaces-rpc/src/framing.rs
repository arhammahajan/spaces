use anyhow::{Context, Result, bail};
use serde::Serialize;
use spaces_types::rpc::rpc_methods;
use spaces_types::rpc_core::{RpcAuthParams, RpcAuthResult, RpcFrame, RpcId, RpcRequest};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};
use uuid::Uuid;

/// Serializes a JSON-RPC frame as a single newline-delimited NDJSON line.
pub fn encode_frame_line<T: Serialize>(value: &T) -> Result<String> {
    let mut line = serde_json::to_string(value).context("failed to encode NDJSON-RPC frame")?;
    line.push('\n');
    Ok(line)
}

/// Appends a serialized JSON-RPC frame followed by `\n` to `out`.
pub fn append_frame_line<T: Serialize>(value: &T, out: &mut String) -> Result<()> {
    let encoded = serde_json::to_string(value).context("failed to encode NDJSON-RPC frame")?;
    out.push_str(&encoded);
    out.push('\n');
    Ok(())
}

/// Writes and flushes a single NDJSON-RPC frame to `writer`.
pub async fn write_frame<W: AsyncWrite + Unpin, T: Serialize>(
    writer: &mut W,
    value: &T,
) -> Result<()> {
    let line = encode_frame_line(value)?;
    writer
        .write_all(line.as_bytes())
        .await
        .context("failed to write NDJSON-RPC frame")?;
    writer
        .flush()
        .await
        .context("failed to flush NDJSON-RPC frame")?;
    Ok(())
}

/// Reads the next non-empty trimmed NDJSON line from `reader`, returning `Ok(None)` on EOF.
pub async fn read_line_trimmed<'a, R: AsyncBufRead + Unpin>(
    reader: &mut R,
    buf: &'a mut String,
) -> Result<Option<&'a str>> {
    loop {
        buf.clear();
        let n = reader
            .read_line(buf)
            .await
            .context("failed to read NDJSON-RPC line")?;
        if n == 0 {
            return Ok(None);
        }
        if !buf.trim().is_empty() {
            break;
        }
    }
    Ok(Some(buf.trim()))
}

/// Performs the `rpc.auth` handshake on a split UDS stream and returns the buffered
/// reader, writer, and verified `RpcAuthResult`.
pub async fn authenticate_stream(
    read_half: OwnedReadHalf,
    mut write_half: OwnedWriteHalf,
    params: RpcAuthParams,
) -> Result<(BufReader<OwnedReadHalf>, OwnedWriteHalf, RpcAuthResult)> {
    let auth_id = RpcId::String(format!("auth_{}", Uuid::new_v4()));
    let req = RpcRequest::new(
        auth_id.clone(),
        rpc_methods::AUTH,
        Some(serde_json::to_value(&params).context("failed to serialize rpc.auth params")?),
    );
    write_frame(&mut write_half, &req)
        .await
        .context("failed to send rpc.auth request")?;

    let mut reader = BufReader::new(read_half);
    let mut line = String::new();
    loop {
        let Some(trimmed) = read_line_trimmed(&mut reader, &mut line)
            .await
            .context("failed to read rpc.auth response")?
        else {
            bail!("spacesd closed UDS before replying to rpc.auth");
        };

        let frame: RpcFrame = serde_json::from_str(trimmed)
            .with_context(|| format!("invalid rpc.auth response JSON: {trimmed}"))?;
        let RpcFrame::Response(resp) = frame else {
            continue;
        };
        if resp.id != auth_id {
            continue;
        }
        if let Some(err) = resp.error {
            bail!("rpc.auth rejected ({}): {}", err.code, err.message);
        }
        let result_val = resp.result.context("rpc.auth response missing result")?;
        let auth_res: RpcAuthResult =
            serde_json::from_value(result_val).context("invalid RpcAuthResult payload")?;
        if !auth_res.ok {
            bail!("rpc.auth returned ok=false");
        }
        return Ok((reader, write_half, auth_res));
    }
}

#[cfg(test)]
mod tests {
    use spaces_types::rpc_core::{RpcClientKind, RpcError, RpcErrorCode, RpcResponse};
    use spaces_types::{BootId, PROTOCOL_VERSION, Seq};
    use tokio::net::{UnixListener, UnixStream};

    use super::*;

    #[tokio::test]
    async fn authenticate_stream_succeeds_and_rejects_errors() {
        let short_id = &Uuid::new_v4().simple().to_string()[..8];
        let dir = std::path::PathBuf::from("/tmp").join(format!("srpc-frm-{short_id}"));
        std::fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("d.sock");
        let listener = UnixListener::bind(&sock).unwrap();

        let server = tokio::spawn(async move {
            // Connection 1: success
            let (s1, _) = listener.accept().await.unwrap();
            let (r1, mut w1) = s1.into_split();
            let mut reader = BufReader::new(r1);
            let mut buf = String::new();
            let line = read_line_trimmed(&mut reader, &mut buf)
                .await
                .unwrap()
                .unwrap();
            let req: RpcRequest = serde_json::from_str(line).unwrap();
            assert_eq!(req.method, rpc_methods::AUTH);
            let resp = RpcResponse::ok(
                req.id,
                serde_json::to_value(RpcAuthResult {
                    ok: true,
                    protocol_version: PROTOCOL_VERSION,
                    boot_id: BootId::from("boot_1"),
                    client_id: "pty-host-1".to_owned(),
                    current_seq: Seq(3),
                })
                .unwrap(),
            );
            write_frame(&mut w1, &resp).await.unwrap();

            // Connection 2: unauthorized error
            let (s2, _) = listener.accept().await.unwrap();
            let (r2, mut w2) = s2.into_split();
            let mut reader2 = BufReader::new(r2);
            let line2 = read_line_trimmed(&mut reader2, &mut buf)
                .await
                .unwrap()
                .unwrap();
            let req2: RpcRequest = serde_json::from_str(line2).unwrap();
            let err_resp = RpcResponse::err(
                req2.id,
                RpcError::new(RpcErrorCode::Unauthorized, "bad tok"),
            );
            write_frame(&mut w2, &err_resp).await.unwrap();
        });

        let stream1 = UnixStream::connect(&sock).await.unwrap();
        let (r1, w1) = stream1.into_split();
        let (_reader, _writer, auth) = authenticate_stream(
            r1,
            w1,
            RpcAuthParams {
                protocol_version: PROTOCOL_VERSION,
                client_kind: RpcClientKind::PtyHost,
                client_id: Some("pty-host-1".to_owned()),
                token: Some("tok".to_owned()),
                label: Some("spaces-pty".to_owned()),
            },
        )
        .await
        .expect("auth should succeed");
        assert!(auth.ok);
        assert_eq!(auth.client_id, "pty-host-1");

        let stream2 = UnixStream::connect(&sock).await.unwrap();
        let (r2, w2) = stream2.into_split();
        let err = authenticate_stream(
            r2,
            w2,
            RpcAuthParams {
                protocol_version: PROTOCOL_VERSION,
                client_kind: RpcClientKind::PtyHost,
                client_id: None,
                token: Some("wrong".to_owned()),
                label: None,
            },
        )
        .await
        .expect_err("auth should fail");
        assert!(err.to_string().contains("rpc.auth rejected"));

        server.await.unwrap();
        std::fs::remove_dir_all(&dir).ok();
    }
}
