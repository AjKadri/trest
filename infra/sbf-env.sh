# Source to get the Solana/Rust toolchain on the server (kept in /opt/fork-test/toolchain).
export TC=/opt/fork-test/toolchain
export RUSTUP_HOME=$TC/rustup CARGO_HOME=$TC/cargo HOME=$TC/home
export PATH=$TC/agave/solana-release/bin:$TC/cargo/bin:$PATH
