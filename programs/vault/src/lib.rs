//! Advance vault.
//!
//! A user escrows JitoSOL. The program advances USDC from a pool into a Phoenix isolated subaccount
//! that a program PDA owns; the user's wallet is only a trading delegate there. Staking rewards on the
//! escrowed JitoSOL repay the advance (plus a fee) in SOL terms; then anyone can settle.
//!
//! Phoenix and Ember (Phoenix's USDC <-> PhUSD converter) instructions are built by the client with the
//! Phoenix SDK and passed in as "inner instructions". The program runs them signed by the per-user
//! authority PDA only if each one is on the allowlist for the calling instruction, and then checks the
//! outcome (collateral, token balances, delegate) itself. A dishonest client can make a call fail,
//! never move funds anywhere the post-checks don't allow.
//!
//! Instruction list (first byte = tag), accounts in order; "rest" = accounts used by inner instructions.
//!   0 InitConfig    {apy_bps u16, fee_bps u16, cap_bps u16, max_age_ms u64}
//!                   admin(s,w) config(w) program_data system
//!   1 SetConfig     {apy_bps u16, fee_bps u16, cap_bps u16, max_age_ms u64, paused u8}
//!                   admin(s) config(w)
//!   2 Open          {jitosol u64, advance_usdc u64, rent_topup u64, inner}
//!                   user(s,w) config vault(w) authority(w) user_jitosol(w) escrow(w) stake_pool oracle
//!                   token system, rest
//!   3 Fund          {inner}
//!                   user(s) config vault(w) authority(w) pool pool_usdc(w) authority_usdc(w) sub0 sub1 token, rest
//!   4 WithdrawProfit{inner}
//!                   user(s) vault(w) authority(w) authority_usdc(w) user_usdc(w) sub0 sub1 token, rest
//!   5 Unwind        {mode u8: 1 settle, 2 exit; min_jitosol_back u64 (exit; 0 = none); inner}
//!                   caller(s) vault(w) authority(w) authority_usdc sub0 sub1 stake_pool config oracle, rest
//!   6 Settle        {}
//!                   caller(s) vault(w) authority authority_usdc(w) user_usdc(w) escrow(w) user_jitosol(w)
//!                   pool_jitosol(w) stake_pool token
//!   7 Exit          {min_jitosol_back u64 (optional; 0 or absent = no minimum)}
//!                   user(s) config vault(w) authority authority_usdc(w) user_usdc(w) pool_usdc(w) escrow(w)
//!                   user_jitosol(w) pool_jitosol(w) stake_pool oracle token
//!   8 ExitQuote     {} read-only view, result in return data (see `ExitSplit::to_bytes`)
//!                   config vault authority_usdc sub0 sub1 stake_pool oracle
//!
//! Inner instruction encoding: n u8, then per instruction: program_index u8, n_accounts u8,
//! n_accounts x (index u8, flags u8: bit0 writable, bit1 signer), data_len u16, data.
//! Indexes point into "rest".

use solana_program::{
    account_info::AccountInfo,
    clock::Clock,
    entrypoint,
    entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction},
    msg,
    program::{invoke, invoke_signed, set_return_data},
    program_error::ProgramError,
    pubkey,
    pubkey::Pubkey,
    rent::Rent,
    sysvar::Sysvar,
};

entrypoint!(process_instruction);

// ---------------------------------------------------------------- constants
pub const PHOENIX: Pubkey = pubkey!("EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih");
pub const EMBER: Pubkey = pubkey!("EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy");
pub const EMBER_STATE: Pubkey = pubkey!("6ur7v6AXNpnHeEb6xuk7PyezvZ1i5GrgYyWZkNCpzbRz");
pub const TOKEN: Pubkey = pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const SYSTEM: Pubkey = pubkey!("11111111111111111111111111111111");
pub const BPF_UPGRADEABLE: Pubkey = pubkey!("BPFLoaderUpgradeab1e11111111111111111111111");
pub const USDC_MINT: Pubkey = pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
pub const PHUSD_MINT: Pubkey = pubkey!("PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A");
pub const JITOSOL_MINT: Pubkey = pubkey!("J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn");
pub const STAKE_POOL: Pubkey = pubkey!("Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb");
pub const STAKE_POOL_PROGRAM: Pubkey = pubkey!("SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy");
/// Phoenix PerpAssetMap: holds the SOL oracle/mark price Phoenix uses for SOL-PERP.
pub const ORACLE: Pubkey = pubkey!("2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC");

// Phoenix instruction discriminators (first 8 bytes of instruction data).
const PX_REGISTER: [u8; 8] = [0x4b, 0xf3, 0xe0, 0xa7, 0x01, 0x05, 0x33, 0x20];
const PX_DEPOSIT: [u8; 8] = [0xca, 0x27, 0x34, 0xd3, 0x35, 0x14, 0xfa, 0x58];
const PX_SYNC: [u8; 8] = [0xaf, 0x89, 0xd9, 0x0b, 0xeb, 0x27, 0x96, 0x13];
const PX_TRANSFER: [u8; 8] = [0x9d, 0xa3, 0x3f, 0x1b, 0xf2, 0x48, 0xfb, 0x61];
const PX_CHILD_TO_PARENT: [u8; 8] = [0x33, 0x64, 0xb1, 0x73, 0x8b, 0x87, 0xf7, 0x8b];
const PX_DELEGATE: [u8; 8] = [0x03, 0xa4, 0xc0, 0x6a, 0x77, 0x5b, 0x7a, 0xe0];
const PX_WITHDRAW: [u8; 8] = [0xf1, 0x24, 0x1d, 0x6f, 0xd0, 0x1f, 0x68, 0xd9];
const EMBER_DEPOSIT: [u8; 8] = [0xf2, 0x23, 0xc6, 0x89, 0x52, 0xe1, 0xf2, 0xb6];
const EMBER_WITHDRAW: [u8; 8] = [0xb7, 0x12, 0x46, 0x9c, 0x94, 0x6d, 0xa1, 0x22];
const TOKEN_APPROVE: u8 = 4;

const TRADER_DISC: [u8; 8] = [0x29, 0x61, 0x49, 0x69, 0x6e, 0xd6, 0x70, 0x09];
const CONFIG_DISC: [u8; 8] = *b"ADVCFG01";
const VAULT_DISC: [u8; 8] = *b"ADVVLT01";
const CONFIG_LEN: usize = 64;
const VAULT_LEN: usize = 160;
/// Open and Fund must happen within this window, since the advance is priced at Open.
pub const FUND_WINDOW_SECS: i64 = 600;
const SOL_BASE_LOTS_PER_SOL: u128 = 100; // SOL-PERP base lot = 0.01 SOL

pub const ST_IDLE: u8 = 0;
pub const ST_DEPOSITED: u8 = 1;
pub const ST_ACTIVE: u8 = 2;
pub const ST_UNWOUND_SETTLE: u8 = 3;
pub const ST_UNWOUND_EXIT: u8 = 4;

#[repr(u32)]
pub enum VaultError {
    Paused = 6000,
    AdvanceActive,
    WrongStatus,
    OverCap,
    OracleStale,
    BadOracle,
    BadAccount,
    NotFlat,
    TargetNotMet,
    InnerNotAllowed,
    PostCheckFailed,
    NoProfit,
    Unauthorized,
    QuoteExpired,
    ZeroAmount,
    BadConfig,
    /// Early exit would return less JitoSOL than the user's confirmed minimum (the price moved against them).
    BelowMinimum,
}
impl From<VaultError> for ProgramError {
    fn from(e: VaultError) -> Self {
        ProgramError::Custom(e as u32)
    }
}
macro_rules! req {
    ($c:expr, $e:expr, $($m:tt)*) => { if !$c { msg!($($m)*); return Err($e.into()); } };
}

// ---------------------------------------------------------------- small helpers
fn u16_at(d: &[u8], o: usize) -> u16 { u16::from_le_bytes(d[o..o + 2].try_into().unwrap()) }
fn u64_at(d: &[u8], o: usize) -> u64 { u64::from_le_bytes(d[o..o + 8].try_into().unwrap()) }
fn i64_at(d: &[u8], o: usize) -> i64 { i64::from_le_bytes(d[o..o + 8].try_into().unwrap()) }
fn key_at(d: &[u8], o: usize) -> Pubkey { Pubkey::new_from_array(d[o..o + 32].try_into().unwrap()) }
fn put_u64(d: &mut [u8], o: usize, v: u64) { d[o..o + 8].copy_from_slice(&v.to_le_bytes()); }
fn ceil_div(a: u128, b: u128) -> u128 { (a + b - 1) / b }
fn to_u64(v: u128) -> Result<u64, ProgramError> { u64::try_from(v).map_err(|_| ProgramError::ArithmeticOverflow) }

struct Cursor<'a> { d: &'a [u8], o: usize }
impl<'a> Cursor<'a> {
    fn u8(&mut self) -> Result<u8, ProgramError> { let v = *self.d.get(self.o).ok_or(ProgramError::InvalidInstructionData)?; self.o += 1; Ok(v) }
    fn u16(&mut self) -> Result<u16, ProgramError> { self.need(2)?; let v = u16_at(self.d, self.o); self.o += 2; Ok(v) }
    fn u64(&mut self) -> Result<u64, ProgramError> { self.need(8)?; let v = u64_at(self.d, self.o); self.o += 8; Ok(v) }
    fn bytes(&mut self, n: usize) -> Result<&'a [u8], ProgramError> { self.need(n)?; let v = &self.d[self.o..self.o + n]; self.o += n; Ok(v) }
    fn need(&self, n: usize) -> Result<(), ProgramError> { if self.o + n > self.d.len() { Err(ProgramError::InvalidInstructionData) } else { Ok(()) } }
}

pub fn config_pda(program_id: &Pubkey) -> (Pubkey, u8) { Pubkey::find_program_address(&[b"config"], program_id) }
pub fn pool_pda(program_id: &Pubkey) -> (Pubkey, u8) { Pubkey::find_program_address(&[b"pool"], program_id) }
pub fn vault_pda(program_id: &Pubkey, user: &Pubkey) -> (Pubkey, u8) { Pubkey::find_program_address(&[b"vault", user.as_ref()], program_id) }
pub fn authority_pda(program_id: &Pubkey, user: &Pubkey) -> (Pubkey, u8) { Pubkey::find_program_address(&[b"authority", user.as_ref()], program_id) }

/// SPL token account: (mint, owner, amount).
fn token_account(a: &AccountInfo) -> Result<(Pubkey, Pubkey, u64), ProgramError> {
    req!(*a.owner == TOKEN, VaultError::BadAccount, "not a token account: {}", a.key);
    let d = a.try_borrow_data()?;
    req!(d.len() >= 165, VaultError::BadAccount, "not a token account: {}", a.key);
    Ok((key_at(&d, 0), key_at(&d, 32), u64_at(&d, 64)))
}
fn check_token(a: &AccountInfo, mint: &Pubkey, owner: &Pubkey) -> Result<u64, ProgramError> {
    let (m, o, amt) = token_account(a)?;
    req!(m == *mint && o == *owner, VaultError::BadAccount, "token account {} must be mint {} owner {}", a.key, mint, owner);
    Ok(amt)
}

/// Jito stake pool rate: (total_lamports, pool_token_supply).
fn stake_rate(a: &AccountInfo) -> Result<(u128, u128), ProgramError> {
    req!(*a.key == STAKE_POOL && *a.owner == STAKE_POOL_PROGRAM, VaultError::BadAccount, "wrong stake pool");
    let d = a.try_borrow_data()?;
    let (tl, s) = (u64_at(&d, 258) as u128, u64_at(&d, 266) as u128);
    req!(tl > 0 && s > 0, VaultError::BadAccount, "empty stake pool");
    Ok((tl, s))
}

/// SOL price in micro-USD per SOL from Phoenix's SOL-PERP mark price, rejected if older than max_age_ms.
pub fn oracle_price(a: &AccountInfo, max_age_ms: u64) -> Result<u64, ProgramError> {
    req!(*a.key == ORACLE && *a.owner == PHOENIX, VaultError::BadOracle, "wrong oracle account");
    let d = a.try_borrow_data()?;
    req!(d.len() >= 1048 && &d[48..52] == b"SOL\0", VaultError::BadOracle, "SOL entry not where expected");
    let ticks = u64_at(&d, 88) as u128;
    let tick_size = u64_at(&d, 1000) as u128;
    let mut ts_ms = 0u64;
    for i in 0..5 { ts_ms = ts_ms.max(u64_at(&d, 912 + 8 * i)); }
    let now_ms = (Clock::get()?.unix_timestamp.max(0) as u64).saturating_mul(1000);
    let age = now_ms.saturating_sub(ts_ms);
    req!(age <= max_age_ms, VaultError::OracleStale, "oracle stale: {} ms old (max {})", age, max_age_ms);
    let price = ticks * tick_size * SOL_BASE_LOTS_PER_SOL; // quote lots (1e-6 USD) per SOL
    req!(price > 0, VaultError::BadOracle, "zero price");
    to_u64(price)
}

/// Phoenix trader account owned by `authority`: (collateral in micro-USD, flat, position authority).
fn trader(a: &AccountInfo, authority: &Pubkey, sub: u8) -> Result<(i64, bool, Pubkey), ProgramError> {
    req!(*a.owner == PHOENIX, VaultError::BadAccount, "not a Phoenix account: {}", a.key);
    let d = a.try_borrow_data()?;
    req!(d.len() >= 240 && d[0..8] == TRADER_DISC && key_at(&d, 56) == *authority && d[154] == 0 && d[155] == sub,
        VaultError::BadAccount, "not our Phoenix trader sub{}: {}", sub, a.key);
    let len = u64_at(&d, 224) as usize;
    let mut flat = true;
    for i in 0..len {
        let o = 240 + 40 * i;
        req!(o + 16 <= d.len(), VaultError::BadAccount, "trader entries out of range");
        let asset = u64_at(&d, o) & 0xFFFF_FFFF;
        if asset < 0xFF00_0000 && i64_at(&d, o + 8) != 0 { flat = false; }
    }
    Ok((i64_at(&d, 88), flat, key_at(&d, 120)))
}
fn collateral(c: i64) -> u64 { c.max(0) as u64 }

fn token_transfer<'a>(from: &AccountInfo<'a>, to: &AccountInfo<'a>, owner: &AccountInfo<'a>, token: &AccountInfo<'a>, amount: u64, seeds: &[&[u8]]) -> ProgramResult {
    if amount == 0 { return Ok(()); }
    let mut data = vec![3u8];
    data.extend_from_slice(&amount.to_le_bytes());
    let ix = Instruction { program_id: *token.key, accounts: vec![AccountMeta::new(*from.key, false), AccountMeta::new(*to.key, false), AccountMeta::new_readonly(*owner.key, true)], data };
    let infos = [from.clone(), to.clone(), owner.clone(), token.clone()];
    if seeds.is_empty() { invoke(&ix, &infos) } else { invoke_signed(&ix, &infos, &[seeds]) }
}
fn system_transfer<'a>(from: &AccountInfo<'a>, to: &AccountInfo<'a>, system: &AccountInfo<'a>, lamports: u64) -> ProgramResult {
    let mut data = vec![2u8, 0, 0, 0];
    data.extend_from_slice(&lamports.to_le_bytes());
    invoke(&Instruction { program_id: SYSTEM, accounts: vec![AccountMeta::new(*from.key, true), AccountMeta::new(*to.key, false)], data }, &[from.clone(), to.clone(), system.clone()])
}
fn create_pda_account<'a>(payer: &AccountInfo<'a>, new: &AccountInfo<'a>, system: &AccountInfo<'a>, space: usize, owner: &Pubkey, seeds: &[&[u8]]) -> ProgramResult {
    let lamports = Rent::get()?.minimum_balance(space);
    let mut data = vec![0u8, 0, 0, 0];
    data.extend_from_slice(&lamports.to_le_bytes());
    data.extend_from_slice(&(space as u64).to_le_bytes());
    data.extend_from_slice(owner.as_ref());
    invoke_signed(&Instruction { program_id: SYSTEM, accounts: vec![AccountMeta::new(*payer.key, true), AccountMeta::new(*new.key, true)], data }, &[payer.clone(), new.clone(), system.clone()], &[seeds])
}

// ---------------------------------------------------------------- inner instructions
#[derive(Clone, Copy, PartialEq)]
enum Allowed { PxRegister, PxDeposit, PxSync, PxTransfer, PxChildToParent, PxDelegate, PxWithdraw, EmberDeposit, EmberWithdraw, TokenApprove }

fn classify(program: &Pubkey, data: &[u8]) -> Option<Allowed> {
    if *program == TOKEN { return if data.first() == Some(&TOKEN_APPROVE) { Some(Allowed::TokenApprove) } else { None }; }
    if data.len() < 8 { return None; }
    let disc: [u8; 8] = data[0..8].try_into().unwrap();
    if *program == PHOENIX {
        return match disc {
            PX_REGISTER => Some(Allowed::PxRegister), PX_DEPOSIT => Some(Allowed::PxDeposit), PX_SYNC => Some(Allowed::PxSync),
            PX_TRANSFER => Some(Allowed::PxTransfer), PX_CHILD_TO_PARENT => Some(Allowed::PxChildToParent),
            PX_DELEGATE => Some(Allowed::PxDelegate), PX_WITHDRAW => Some(Allowed::PxWithdraw), _ => None,
        };
    }
    if *program == EMBER {
        return match disc { EMBER_DEPOSIT => Some(Allowed::EmberDeposit), EMBER_WITHDRAW => Some(Allowed::EmberWithdraw), _ => None };
    }
    None
}

/// Run client-supplied inner instructions signed by the authority PDA, if each is on `allowed`.
fn run_inner(cur: &mut Cursor, rest: &[AccountInfo], allowed: &[Allowed], authority: &Pubkey, seeds: &[&[u8]]) -> ProgramResult {
    let n = cur.u8()?;
    for _ in 0..n {
        let prog = rest.get(cur.u8()? as usize).ok_or(ProgramError::NotEnoughAccountKeys)?;
        let na = cur.u8()? as usize;
        let mut metas = Vec::with_capacity(na);
        for _ in 0..na {
            let a = rest.get(cur.u8()? as usize).ok_or(ProgramError::NotEnoughAccountKeys)?;
            let flags = cur.u8()?;
            let signer = flags & 2 != 0;
            req!(!signer || a.key == authority || a.is_signer, VaultError::InnerNotAllowed, "inner signer not allowed: {}", a.key);
            metas.push(AccountMeta { pubkey: *a.key, is_signer: signer, is_writable: flags & 1 != 0 });
        }
        let dl = cur.u16()? as usize;
        let data = cur.bytes(dl)?;
        let kind = classify(prog.key, data);
        req!(kind.map_or(false, |k| allowed.contains(&k)), VaultError::InnerNotAllowed, "inner instruction not allowed here: {}", prog.key);
        if kind == Some(Allowed::TokenApprove) {
            // Only approve Ember to pull PhUSD out of the authority's own PhUSD account (for Ember withdraw).
            req!(metas.len() >= 3, VaultError::InnerNotAllowed, "bad approve");
            let src = rest.iter().find(|a| *a.key == metas[0].pubkey).unwrap();
            let (mint, owner, _) = token_account(src)?;
            req!(mint == PHUSD_MINT && owner == *authority && metas[1].pubkey == EMBER_STATE, VaultError::InnerNotAllowed, "approve only PhUSD to Ember");
        }
        invoke_signed(&Instruction { program_id: *prog.key, accounts: metas, data: data.to_vec() }, rest, &[seeds])?;
    }
    Ok(())
}

// ---------------------------------------------------------------- state
pub struct Config { pub admin: Pubkey, pub apy_bps: u16, pub fee_bps: u16, pub cap_bps: u16, pub paused: bool, pub max_age_ms: u64 }
fn load_config(program_id: &Pubkey, a: &AccountInfo) -> Result<Config, ProgramError> {
    req!(a.owner == program_id && *a.key == config_pda(program_id).0, VaultError::BadAccount, "wrong config account");
    let d = a.try_borrow_data()?;
    req!(d.len() >= CONFIG_LEN && d[0..8] == CONFIG_DISC, VaultError::BadAccount, "config not initialized");
    Ok(Config { admin: key_at(&d, 8), apy_bps: u16_at(&d, 40), fee_bps: u16_at(&d, 42), cap_bps: u16_at(&d, 44), paused: d[46] != 0, max_age_ms: u64_at(&d, 48) })
}
fn store_config(a: &AccountInfo, c: &Config) -> ProgramResult {
    req!(c.apy_bps <= 5000 && c.fee_bps <= 5000 && c.cap_bps <= 10000 && c.max_age_ms > 0, VaultError::BadConfig, "config out of range");
    let mut d = a.try_borrow_mut_data()?;
    d[0..8].copy_from_slice(&CONFIG_DISC);
    d[8..40].copy_from_slice(c.admin.as_ref());
    d[40..42].copy_from_slice(&c.apy_bps.to_le_bytes());
    d[42..44].copy_from_slice(&c.fee_bps.to_le_bytes());
    d[44..46].copy_from_slice(&c.cap_bps.to_le_bytes());
    d[46] = c.paused as u8;
    put_u64(&mut d, 48, c.max_age_ms);
    Ok(())
}

#[derive(Default)]
pub struct Vault {
    pub user: Pubkey, pub status: u8, pub bump: u8, pub auth_bump: u8,
    pub jitosol: u64, pub deposit_value: u64, pub advance_usdc: u64, pub price: u64, pub target: u64,
    pub opened_at: i64, pub usdc_released: u64, pub advances: u64, pub rate_tl: u64, pub rate_supply: u64,
}
fn load_vault(program_id: &Pubkey, a: &AccountInfo) -> Result<Vault, ProgramError> {
    req!(a.owner == program_id, VaultError::BadAccount, "wrong vault account");
    let d = a.try_borrow_data()?;
    req!(d.len() >= VAULT_LEN && d[0..8] == VAULT_DISC, VaultError::BadAccount, "vault not initialized");
    let v = Vault {
        user: key_at(&d, 8), status: d[40], bump: d[41], auth_bump: d[42],
        jitosol: u64_at(&d, 48), deposit_value: u64_at(&d, 56), advance_usdc: u64_at(&d, 64), price: u64_at(&d, 72),
        target: u64_at(&d, 80), opened_at: i64_at(&d, 88), usdc_released: u64_at(&d, 96), advances: u64_at(&d, 104),
        rate_tl: u64_at(&d, 112), rate_supply: u64_at(&d, 120),
    };
    req!(*a.key == Pubkey::create_program_address(&[b"vault", v.user.as_ref(), &[v.bump]], program_id)?, VaultError::BadAccount, "vault PDA mismatch");
    Ok(v)
}
fn store_vault(a: &AccountInfo, v: &Vault) -> ProgramResult {
    let mut d = a.try_borrow_mut_data()?;
    d[0..8].copy_from_slice(&VAULT_DISC);
    d[8..40].copy_from_slice(v.user.as_ref());
    d[40] = v.status; d[41] = v.bump; d[42] = v.auth_bump;
    put_u64(&mut d, 48, v.jitosol); put_u64(&mut d, 56, v.deposit_value); put_u64(&mut d, 64, v.advance_usdc);
    put_u64(&mut d, 72, v.price); put_u64(&mut d, 80, v.target); d[88..96].copy_from_slice(&v.opened_at.to_le_bytes());
    put_u64(&mut d, 96, v.usdc_released); put_u64(&mut d, 104, v.advances); put_u64(&mut d, 112, v.rate_tl); put_u64(&mut d, 120, v.rate_supply);
    Ok(())
}
fn check_authority(program_id: &Pubkey, v: &Vault, a: &AccountInfo) -> ProgramResult {
    req!(*a.key == Pubkey::create_program_address(&[b"authority", v.user.as_ref(), &[v.auth_bump]], program_id)?, VaultError::BadAccount, "authority PDA mismatch");
    Ok(())
}

// ---------------------------------------------------------------- math (pure, unit-tested)
/// Max advance in micro-USDC: cap_bps of 12 months of expected rewards on the deposit, at `price`.
pub fn advance_cap(deposit_value: u64, apy_bps: u16, cap_bps: u16, price: u64) -> u64 {
    let rewards = deposit_value as u128 * apy_bps as u128 / 10_000;
    let cap_lamports = rewards * cap_bps as u128 / 10_000;
    (cap_lamports * price as u128 / 1_000_000_000) as u64
}
/// Repayment target in lamports: the advance's SOL value at open x (1 + fee).
pub fn repayment_target(advance_usdc: u64, price: u64, fee_bps: u16) -> u64 {
    let sol = ceil_div(advance_usdc as u128 * 1_000_000_000, price as u128);
    ceil_div(sol * (10_000 + fee_bps as u128), 10_000) as u64
}
pub fn sol_value(jitosol: u64, tl: u128, s: u128) -> u64 { (jitosol as u128 * tl / s) as u64 }

/// Settlement split: Some((jitosol_to_pool, jitosol_to_user)) once the user's share is still worth at
/// least the deposit value after the pool takes its target; None before that.
pub fn settle_split(v: &Vault, tl: u128, s: u128) -> Option<(u64, u64)> {
    let pool = ceil_div(v.target as u128 * s, tl) as u64;
    if pool > v.jitosol { return None; }
    let user = v.jitosol - pool;
    if sol_value(user, tl, s) < v.deposit_value { return None; }
    Some((pool, user))
}

/// Early exit split. `usdc` = USDC available from the Phoenix account (or already unwound).
#[derive(Default, Debug, PartialEq)]
pub struct ExitSplit {
    pub usdc: u64, pub usdc_to_pool: u64, pub usdc_to_user: u64,
    pub jitosol_to_pool: u64, pub jitosol_to_user: u64,
    pub debt_lamports: u64, pub unpaid_lamports: u64, pub growth_lamports: u64, pub principal_taken_lamports: u64, pub price: u64,
}
impl ExitSplit {
    pub fn to_bytes(&self) -> Vec<u8> {
        [self.usdc, self.usdc_to_pool, self.usdc_to_user, self.jitosol_to_pool, self.jitosol_to_user, self.debt_lamports,
         self.unpaid_lamports, self.growth_lamports, self.principal_taken_lamports, self.price]
            .iter().flat_map(|x| x.to_le_bytes()).collect()
    }
}
pub fn exit_split(v: &Vault, usdc: u64, price: u64, tl: u128, s: u128) -> ExitSplit {
    let debt = if v.status == ST_DEPOSITED { 0 } else { v.target };
    let value_now = sol_value(v.jitosol, tl, s);
    let growth = value_now.saturating_sub(v.deposit_value);
    let usdc_debt = if debt == 0 { 0 } else { ceil_div(debt as u128 * price as u128, 1_000_000_000) as u64 };
    let usdc_to_pool = usdc.min(usdc_debt);
    let unpaid = if usdc_to_pool >= usdc_debt { 0 } else { (ceil_div((usdc_debt - usdc_to_pool) as u128 * 1_000_000_000, price as u128) as u64).min(debt) };
    let jitosol_to_pool = (ceil_div(unpaid as u128 * s, tl) as u64).min(v.jitosol);
    ExitSplit {
        usdc, usdc_to_pool, usdc_to_user: usdc - usdc_to_pool, jitosol_to_pool, jitosol_to_user: v.jitosol - jitosol_to_pool,
        debt_lamports: debt, unpaid_lamports: unpaid, growth_lamports: growth, principal_taken_lamports: unpaid.saturating_sub(growth), price,
    }
}

// ---------------------------------------------------------------- entrypoint
pub fn process_instruction(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let mut cur = Cursor { d: data, o: 0 };
    match cur.u8()? {
        0 => init_config(program_id, accounts, &mut cur),
        1 => set_config(program_id, accounts, &mut cur),
        2 => open(program_id, accounts, &mut cur),
        3 => fund(program_id, accounts, &mut cur),
        4 => withdraw_profit(program_id, accounts, &mut cur),
        5 => unwind(program_id, accounts, &mut cur),
        6 => settle(program_id, accounts),
        7 => exit(program_id, accounts, &mut cur),
        8 => exit_quote(program_id, accounts),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

fn init_config(program_id: &Pubkey, acc: &[AccountInfo], cur: &mut Cursor) -> ProgramResult {
    let [admin, config, program_data, system, ..] = acc else { return Err(ProgramError::NotEnoughAccountKeys) };
    req!(admin.is_signer, VaultError::Unauthorized, "admin must sign");
    // Only the program's upgrade authority may create the config.
    let (pd, _) = Pubkey::find_program_address(&[program_id.as_ref()], &BPF_UPGRADEABLE);
    req!(*program_data.key == pd && *program_data.owner == BPF_UPGRADEABLE, VaultError::BadAccount, "wrong program data account");
    {
        let d = program_data.try_borrow_data()?;
        req!(d.len() >= 45 && d[12] == 1 && key_at(&d, 13) == *admin.key, VaultError::Unauthorized, "signer is not the upgrade authority");
    }
    let (cfg, bump) = config_pda(program_id);
    req!(*config.key == cfg && config.data_len() == 0, VaultError::BadAccount, "config exists or wrong address");
    create_pda_account(admin, config, system, CONFIG_LEN, program_id, &[b"config", &[bump]])?;
    let c = Config { admin: *admin.key, apy_bps: cur.u16()?, fee_bps: cur.u16()?, cap_bps: cur.u16()?, paused: false, max_age_ms: cur.u64()? };
    store_config(config, &c)?;
    msg!("config: admin {} apy {}bps fee {}bps cap {}bps max oracle age {}ms", c.admin, c.apy_bps, c.fee_bps, c.cap_bps, c.max_age_ms);
    Ok(())
}

fn set_config(program_id: &Pubkey, acc: &[AccountInfo], cur: &mut Cursor) -> ProgramResult {
    let [admin, config, ..] = acc else { return Err(ProgramError::NotEnoughAccountKeys) };
    let mut c = load_config(program_id, config)?;
    req!(admin.is_signer && *admin.key == c.admin, VaultError::Unauthorized, "only the admin");
    c.apy_bps = cur.u16()?; c.fee_bps = cur.u16()?; c.cap_bps = cur.u16()?; c.max_age_ms = cur.u64()?; c.paused = cur.u8()? != 0;
    store_config(config, &c)?;
    msg!("config: apy {}bps fee {}bps cap {}bps max oracle age {}ms paused {}", c.apy_bps, c.fee_bps, c.cap_bps, c.max_age_ms, c.paused);
    Ok(())
}

/// Escrow JitoSOL, price the advance, check the cap, (optionally) register the Phoenix accounts.
fn open(program_id: &Pubkey, acc: &[AccountInfo], cur: &mut Cursor) -> ProgramResult {
    let [user, config, vault, authority, user_jito, escrow, stake_pool, oracle, token, system, rest @ ..] = acc else { return Err(ProgramError::NotEnoughAccountKeys) };
    req!(user.is_signer, VaultError::Unauthorized, "user must sign");
    let cfg = load_config(program_id, config)?;
    req!(!cfg.paused, VaultError::Paused, "paused: no new advances");
    let (jitosol, advance_usdc, rent_topup) = (cur.u64()?, cur.u64()?, cur.u64()?);
    req!(jitosol > 0 && advance_usdc > 0, VaultError::ZeroAmount, "amounts must be > 0");

    let (vkey, vbump) = vault_pda(program_id, user.key);
    let (akey, abump) = authority_pda(program_id, user.key);
    req!(*vault.key == vkey && *authority.key == akey, VaultError::BadAccount, "wrong vault/authority PDA");
    if vault.data_len() == 0 {
        create_pda_account(user, vault, system, VAULT_LEN, program_id, &[b"vault", user.key.as_ref(), &[vbump]])?;
        store_vault(vault, &Vault { user: *user.key, bump: vbump, auth_bump: abump, ..Default::default() })?;
    }
    let mut v = load_vault(program_id, vault)?;
    req!(v.status == ST_IDLE, VaultError::AdvanceActive, "an advance is already open for this wallet (status {})", v.status);

    check_token(user_jito, &JITOSOL_MINT, user.key)?;
    req!(check_token(escrow, &JITOSOL_MINT, vault.key)? == 0, VaultError::BadAccount, "escrow must be empty");
    let (tl, s) = stake_rate(stake_pool)?;
    let price = oracle_price(oracle, cfg.max_age_ms)?;
    let deposit_value = sol_value(jitosol, tl, s);
    let cap = advance_cap(deposit_value, cfg.apy_bps, cfg.cap_bps, price);
    req!(advance_usdc <= cap, VaultError::OverCap, "advance {} over cap {} (micro-USDC)", advance_usdc, cap);

    token_transfer(user_jito, escrow, user, token, jitosol, &[])?;
    if rent_topup > 0 { system_transfer(user, authority, system, rent_topup)?; }
    run_inner(cur, rest, &[Allowed::PxRegister], &akey, &[b"authority", user.key.as_ref(), &[abump]])?;

    v.status = ST_DEPOSITED; v.jitosol = jitosol; v.deposit_value = deposit_value; v.advance_usdc = advance_usdc;
    v.price = price; v.target = repayment_target(advance_usdc, price, cfg.fee_bps); v.opened_at = Clock::get()?.unix_timestamp;
    v.usdc_released = 0; v.rate_tl = tl as u64; v.rate_supply = s as u64;
    store_vault(vault, &v)?;
    msg!("open: {} JitoSOL worth {} lamports; advance {} micro-USDC (cap {}) at {} micro-USD/SOL; target {} lamports",
        jitosol, deposit_value, advance_usdc, cap, price, v.target);
    Ok(())
}

/// Move the advance from the pool into the isolated subaccount and make the user its trading delegate.
fn fund(program_id: &Pubkey, acc: &[AccountInfo], cur: &mut Cursor) -> ProgramResult {
    let [user, config, vault, authority, pool, pool_usdc, auth_usdc, sub0, sub1, token, rest @ ..] = acc else { return Err(ProgramError::NotEnoughAccountKeys) };
    let cfg = load_config(program_id, config)?;
    req!(!cfg.paused, VaultError::Paused, "paused: no new advances");
    let mut v = load_vault(program_id, vault)?;
    req!(user.is_signer && *user.key == v.user, VaultError::Unauthorized, "user must sign");
    req!(v.status == ST_DEPOSITED, VaultError::WrongStatus, "fund needs status Deposited, got {}", v.status);
    req!(Clock::get()?.unix_timestamp - v.opened_at <= FUND_WINDOW_SECS, VaultError::QuoteExpired, "quote expired: exit and open again");
    check_authority(program_id, &v, authority)?;
    let (pool_key, pool_bump) = pool_pda(program_id);
    req!(*pool.key == pool_key, VaultError::BadAccount, "wrong pool PDA");
    check_token(pool_usdc, &USDC_MINT, &pool_key)?;
    let usdc_before = check_token(auth_usdc, &USDC_MINT, authority.key)?;
    let (c0, _, _) = trader(sub0, authority.key, 0)?;
    let (c1, _, _) = trader(sub1, authority.key, 1)?;
    let total_before = c0 as i128 + c1 as i128;

    token_transfer(pool_usdc, auth_usdc, pool, token, v.advance_usdc, &[b"pool", &[pool_bump]])?;
    run_inner(cur, rest, &[Allowed::EmberDeposit, Allowed::PxDeposit, Allowed::PxSync, Allowed::PxTransfer, Allowed::PxDelegate], authority.key,
        &[b"authority", v.user.as_ref(), &[v.auth_bump]])?;

    let (c0, _, _) = trader(sub0, authority.key, 0)?;
    let (c1, _, delegate) = trader(sub1, authority.key, 1)?;
    let usdc_after = check_token(auth_usdc, &USDC_MINT, authority.key)?;
    req!(c0 as i128 + c1 as i128 == total_before + v.advance_usdc as i128 && usdc_after == usdc_before && delegate == v.user,
        VaultError::PostCheckFailed, "fund post-check failed: collateral {}+{}, usdc {}, delegate {}", c0, c1, usdc_after, delegate);
    v.status = ST_ACTIVE; v.advances += 1;
    store_vault(vault, &v)?;
    msg!("fund: {} micro-USDC advanced; isolated collateral {}; delegate {}", v.advance_usdc, c1, delegate);
    Ok(())
}

/// Pay out collateral above the advance when the account is flat.
fn withdraw_profit(program_id: &Pubkey, acc: &[AccountInfo], cur: &mut Cursor) -> ProgramResult {
    let [user, vault, authority, auth_usdc, user_usdc, sub0, sub1, token, rest @ ..] = acc else { return Err(ProgramError::NotEnoughAccountKeys) };
    let v = load_vault(program_id, vault)?;
    req!(user.is_signer && *user.key == v.user, VaultError::Unauthorized, "user must sign");
    req!(v.status == ST_ACTIVE, VaultError::WrongStatus, "no active advance");
    check_authority(program_id, &v, authority)?;
    check_token(user_usdc, &USDC_MINT, user.key)?;
    let usdc_before = check_token(auth_usdc, &USDC_MINT, authority.key)?;
    let (c0, f0, _) = trader(sub0, authority.key, 0)?;
    let (c1, f1, _) = trader(sub1, authority.key, 1)?;
    req!(f0 && f1, VaultError::NotFlat, "close the position first");
    let total = c0 as i128 + c1 as i128;
    req!(total > v.advance_usdc as i128, VaultError::NoProfit, "no profit: collateral {} <= advance {}", total, v.advance_usdc);
    let seeds: &[&[u8]] = &[b"authority", v.user.as_ref(), &[v.auth_bump]];
    run_inner(cur, rest, &[Allowed::PxChildToParent, Allowed::PxWithdraw, Allowed::TokenApprove, Allowed::EmberWithdraw, Allowed::PxTransfer, Allowed::PxSync], authority.key, seeds)?;
    let (c0, _, _) = trader(sub0, authority.key, 0)?;
    let (c1, _, delegate) = trader(sub1, authority.key, 1)?;
    let total_after = c0 as i128 + c1 as i128;
    let got = check_token(auth_usdc, &USDC_MINT, authority.key)?.saturating_sub(usdc_before);
    req!(got > 0 && (got as i128) <= total - total_after && total_after >= v.advance_usdc as i128 && delegate == v.user,
        VaultError::PostCheckFailed, "withdraw post-check failed: got {} collateral {} -> {}, delegate {}", got, total, total_after, delegate);
    token_transfer(auth_usdc, user_usdc, authority, token, got, seeds)?;
    msg!("withdraw_profit: {} micro-USDC to user; {} stays as advance", got, total_after);
    Ok(())
}

/// Withdraw everything from Phoenix into the authority's USDC account and revoke the delegate.
/// mode 1 (settle): anyone, once the target is met. mode 2 (exit): the user, any time.
fn unwind(program_id: &Pubkey, acc: &[AccountInfo], cur: &mut Cursor) -> ProgramResult {
    let [caller, vault, authority, auth_usdc, sub0, sub1, stake_pool, config, oracle, rest @ ..] = acc else { return Err(ProgramError::NotEnoughAccountKeys) };
    let mode = cur.u8()?;
    let min_back = cur.u64()?; // exit only: binding minimum JitoSOL back, checked before anything leaves Phoenix
    let mut v = load_vault(program_id, vault)?;
    req!(caller.is_signer, VaultError::Unauthorized, "caller must sign");
    req!(v.status == ST_ACTIVE, VaultError::WrongStatus, "no active advance");
    check_authority(program_id, &v, authority)?;
    match mode {
        1 => { let (tl, s) = stake_rate(stake_pool)?; req!(settle_split(&v, tl, s).is_some(), VaultError::TargetNotMet, "repayment target not met yet"); }
        2 => req!(*caller.key == v.user, VaultError::Unauthorized, "only the user can exit early"),
        _ => return Err(ProgramError::InvalidInstructionData),
    }
    let usdc_before = check_token(auth_usdc, &USDC_MINT, authority.key)?;
    let (c0, f0, _) = trader(sub0, authority.key, 0)?;
    let (c1, f1, _) = trader(sub1, authority.key, 1)?;
    req!(f0 && f1, VaultError::NotFlat, "close the position first");
    if mode == 2 && min_back > 0 {
        let cfg = load_config(program_id, config)?;
        let (tl, s) = stake_rate(stake_pool)?;
        let x = exit_split(&v, collateral(c0) + collateral(c1) + usdc_before, oracle_price(oracle, cfg.max_age_ms)?, tl, s);
        req!(x.jitosol_to_user >= min_back, VaultError::BelowMinimum, "exit would return {} JitoSOL, below your minimum {}", x.jitosol_to_user, min_back);
    }
    run_inner(cur, rest, &[Allowed::PxChildToParent, Allowed::PxWithdraw, Allowed::TokenApprove, Allowed::EmberWithdraw, Allowed::PxDelegate, Allowed::PxSync],
        authority.key, &[b"authority", v.user.as_ref(), &[v.auth_bump]])?;
    let (c0a, _, _) = trader(sub0, authority.key, 0)?;
    let (c1a, _, delegate) = trader(sub1, authority.key, 1)?;
    let usdc_after = check_token(auth_usdc, &USDC_MINT, authority.key)?;
    let expected_left = (c0.min(0) as i128) + (c1.min(0) as i128); // negative balances can't be withdrawn
    req!(c0a as i128 + c1a as i128 <= expected_left.max(0) && collateral(c0a) + collateral(c1a) == 0 && delegate == *authority.key && usdc_after >= usdc_before,
        VaultError::PostCheckFailed, "unwind post-check failed: collateral {}+{}, delegate {}", c0a, c1a, delegate);
    v.usdc_released = usdc_after;
    v.status = if mode == 1 { ST_UNWOUND_SETTLE } else { ST_UNWOUND_EXIT };
    store_vault(vault, &v)?;
    msg!("unwind({}): {} micro-USDC released from Phoenix (collateral was {}+{}); delegate revoked", if mode == 1 { "settle" } else { "exit" }, usdc_after - usdc_before, c0, c1);
    Ok(())
}

fn close_out(vault: &AccountInfo, v: &mut Vault) -> ProgramResult {
    v.status = ST_IDLE; v.jitosol = 0; v.usdc_released = 0;
    store_vault(vault, v)
}

/// Pay the pool its target in JitoSOL, return the rest of the JitoSOL and all released USDC to the user.
fn settle(program_id: &Pubkey, acc: &[AccountInfo]) -> ProgramResult {
    let [caller, vault, authority, auth_usdc, user_usdc, escrow, user_jito, pool_jito, stake_pool, token, ..] = acc else { return Err(ProgramError::NotEnoughAccountKeys) };
    req!(caller.is_signer, VaultError::Unauthorized, "caller must sign");
    let mut v = load_vault(program_id, vault)?;
    req!(v.status == ST_UNWOUND_SETTLE, VaultError::WrongStatus, "run unwind(settle) first");
    check_authority(program_id, &v, authority)?;
    let (tl, s) = stake_rate(stake_pool)?;
    let (to_pool, to_user) = settle_split(&v, tl, s).ok_or(VaultError::TargetNotMet)?;
    check_token(escrow, &JITOSOL_MINT, vault.key)?;
    check_token(user_jito, &JITOSOL_MINT, &v.user)?;
    check_token(pool_jito, &JITOSOL_MINT, &pool_pda(program_id).0)?;
    check_token(user_usdc, &USDC_MINT, &v.user)?;
    let usdc = check_token(auth_usdc, &USDC_MINT, authority.key)?;
    let vseeds: &[&[u8]] = &[b"vault", v.user.as_ref(), &[v.bump]];
    token_transfer(escrow, pool_jito, vault, token, to_pool, vseeds)?;
    token_transfer(escrow, user_jito, vault, token, to_user, vseeds)?;
    token_transfer(auth_usdc, user_usdc, authority, token, usdc, &[b"authority", v.user.as_ref(), &[v.auth_bump]])?;
    msg!("settle: pool {} JitoSOL (target {} lamports); user {} JitoSOL worth {} lamports (deposit value {}) + {} micro-USDC",
        to_pool, v.target, to_user, sol_value(to_user, tl, s), v.deposit_value, usdc);
    close_out(vault, &mut v)
}

/// Early exit: USDC repays the pool first, any SOL-terms debt left comes out of the escrow.
fn exit(program_id: &Pubkey, acc: &[AccountInfo], cur: &mut Cursor) -> ProgramResult {
    let [user, config, vault, authority, auth_usdc, user_usdc, pool_usdc, escrow, user_jito, pool_jito, stake_pool, oracle, token, ..] = acc else { return Err(ProgramError::NotEnoughAccountKeys) };
    let min_back = cur.u64().unwrap_or(0); // optional: binding minimum JitoSOL back from the confirmed quote
    let cfg = load_config(program_id, config)?;
    let mut v = load_vault(program_id, vault)?;
    req!(user.is_signer && *user.key == v.user, VaultError::Unauthorized, "user must sign");
    req!(v.status == ST_UNWOUND_EXIT || v.status == ST_DEPOSITED, VaultError::WrongStatus, "run unwind(exit) first");
    check_authority(program_id, &v, authority)?;
    let pool = pool_pda(program_id).0;
    check_token(escrow, &JITOSOL_MINT, vault.key)?;
    check_token(user_jito, &JITOSOL_MINT, &v.user)?;
    check_token(pool_jito, &JITOSOL_MINT, &pool)?;
    check_token(user_usdc, &USDC_MINT, &v.user)?;
    check_token(pool_usdc, &USDC_MINT, &pool)?;
    let usdc = check_token(auth_usdc, &USDC_MINT, authority.key)?;
    let (tl, s) = stake_rate(stake_pool)?;
    let price = if v.status == ST_DEPOSITED { v.price } else { oracle_price(oracle, cfg.max_age_ms)? };
    let x = exit_split(&v, usdc, price, tl, s);
    req!(x.jitosol_to_user >= min_back, VaultError::BelowMinimum, "exit would return {} JitoSOL, below your minimum {}", x.jitosol_to_user, min_back);
    let aseeds: &[&[u8]] = &[b"authority", v.user.as_ref(), &[v.auth_bump]];
    let vseeds: &[&[u8]] = &[b"vault", v.user.as_ref(), &[v.bump]];
    token_transfer(auth_usdc, pool_usdc, authority, token, x.usdc_to_pool, aseeds)?;
    token_transfer(auth_usdc, user_usdc, authority, token, x.usdc_to_user, aseeds)?;
    token_transfer(escrow, pool_jito, vault, token, x.jitosol_to_pool, vseeds)?;
    token_transfer(escrow, user_jito, vault, token, x.jitosol_to_user, vseeds)?;
    msg!("exit: usdc {} -> pool {} user {}; JitoSOL -> pool {} user {}; debt {} lamports, unpaid after USDC {}, principal taken {}",
        x.usdc, x.usdc_to_pool, x.usdc_to_user, x.jitosol_to_pool, x.jitosol_to_user, x.debt_lamports, x.unpaid_lamports, x.principal_taken_lamports);
    set_return_data(&x.to_bytes());
    close_out(vault, &mut v)
}

/// Read-only: what early exit would do right now. Simulate it and read the return data.
fn exit_quote(program_id: &Pubkey, acc: &[AccountInfo]) -> ProgramResult {
    let [config, vault, auth_usdc, sub0, sub1, stake_pool, oracle, ..] = acc else { return Err(ProgramError::NotEnoughAccountKeys) };
    let cfg = load_config(program_id, config)?;
    let v = load_vault(program_id, vault)?;
    let authority = Pubkey::create_program_address(&[b"authority", v.user.as_ref(), &[v.auth_bump]], program_id)?;
    let (tl, s) = stake_rate(stake_pool)?;
    let usdc = match v.status {
        ST_ACTIVE => { let (c0, _, _) = trader(sub0, &authority, 0)?; let (c1, _, _) = trader(sub1, &authority, 1)?; collateral(c0) + collateral(c1) + check_token(auth_usdc, &USDC_MINT, &authority)? }
        ST_UNWOUND_EXIT | ST_DEPOSITED => check_token(auth_usdc, &USDC_MINT, &authority)?,
        _ => return Err(VaultError::WrongStatus.into()),
    };
    let price = if v.status == ST_DEPOSITED { v.price } else { oracle_price(oracle, cfg.max_age_ms)? };
    let x = exit_split(&v, usdc, price, tl, s);
    msg!("exit_quote: {:?}", x);
    set_return_data(&x.to_bytes());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn vault(jitosol: u64, deposit_value: u64, target: u64, status: u8) -> Vault { Vault { jitosol, deposit_value, target, status, ..Default::default() } }

    #[test]
    fn cap_and_target() {
        // 26.3 SOL deposit, 4.8% APY, 80% cap, $54.44/SOL -> 1.00992 SOL cap -> $54.98
        let cap = advance_cap(26_300_000_000, 480, 8000, 54_440_000);
        assert_eq!(cap, 54_980_044);
        // $40 at $54.44 = 0.73475 SOL; +3% = 0.75679 SOL
        assert_eq!(repayment_target(40_000_000, 54_440_000, 300), 756_796_474);
    }
    #[test]
    fn settle_needs_target() {
        let (tl, s) = (1_315_000_000u128, 1_000_000_000u128);
        let v = vault(20_000_000_000, 26_300_000_000, 756_796_474, ST_ACTIVE);
        assert!(settle_split(&v, tl, s).is_none(), "no growth yet");
        let tl2 = tl * 1_030 / 1_000; // +3% growth = 0.789 SOL > target
        let (p, u) = settle_split(&v, tl2, s).unwrap();
        assert!(sol_value(u, tl2, s) >= v.deposit_value && sol_value(p, tl2, s) >= v.target - 1);
    }
    #[test]
    fn exit_usdc_first() {
        let (tl, s) = (1_315_000_000u128, 1_000_000_000u128);
        let v = vault(20_000_000_000, 26_300_000_000, 756_796_474, ST_ACTIVE);
        let win = exit_split(&v, 100_000_000, 54_440_000, tl, s);
        assert_eq!(win.jitosol_to_pool, 0);
        assert_eq!(win.usdc_to_pool + win.usdc_to_user, 100_000_000);
        let loss = exit_split(&v, 0, 54_440_000, tl, s);
        assert_eq!(loss.unpaid_lamports, 756_796_474);
        assert_eq!(loss.principal_taken_lamports, 756_796_474);
    }
}
