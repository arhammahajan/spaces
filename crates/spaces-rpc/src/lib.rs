pub mod client;
pub mod endpoint;
pub mod framing;

pub use client::{RpcClient, RpcClientConfig, RpcRemoteError};
pub use endpoint::{
    DaemonEndpoint, ENDPOINT_FILE_NAME, EXPECTED_PROTOCOL, load_endpoint, resolve_spaces_dir,
};
pub use framing::{
    append_frame_line, authenticate_stream, encode_frame_line, read_line_trimmed, write_frame,
};
