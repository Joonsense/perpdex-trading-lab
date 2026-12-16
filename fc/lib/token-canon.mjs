// Issuer token addresses, read from each issuer's own page (owner 2026-10-20: scam prevention must apply). The F2 scam check
// (lib/rewards-guard.mjs) uses this table first: a token that calls itself USDC, USDT, USDT0, cbBTC, WETH or USDe must have
// exactly the issuer's address on that chain, whatever Merkl says. Rules for editing this file:
//   - an address goes in only when read from the issuer's own page (or the chain's own docs for a chain predeploy like WETH9),
//     never from an explorer, an aggregator, a token list or memory (memory onchain-token-address-verification);
//   - every row keeps its source URL and the UTC date it was read; a chain name is mapped to its id only through CHAIN_IDS;
//   - a page that redirects to another domain is not followed (developers.sky.money → skyeco.com on 2026-10-20: DAI/USDS
//     are therefore not in the table yet).
// The SWAN executor (the SWAN executor repo swan/exec_bridge) uses its own issuer table in config/rpc.toml; the two are checked separately.

export const CANON_CHECKED_ON = '2026-10-20';

// chain names as the issuers write them → chain id (ids from Merkl /v4/chains, read 2026-10-20). Names not here are skipped.
export const CHAIN_IDS = Object.freeze({
  'Ethereum': 1, 'Arbitrum': 42161, 'Arbitrum One': 42161, 'Base': 8453, 'Avalanche C-Chain': 43114, 'Celo': 42220,
  'HyperEVM': 999, 'Ink': 57073, 'Linea': 59144, 'Monad': 143, 'OP Mainnet': 10, 'Optimism': 10, 'Plasma': 9745,
  'Polygon PoS': 137, 'Sei': 1329, 'Sonic': 146, 'Unichain': 130, 'World Chain': 480, 'ZKsync Era': 324, 'Morph': 2818,
  'Pharos': 1672, 'Plume': 98866, 'X Layer': 196, 'XLayer': 196, 'XDC': 50, 'Berachain': 80094, 'Flare': 14, 'Mantle': 5000,
  'MegaETH': 4326, 'Rootstock': 30, 'Stable': 988, 'Tempo': 4217,
});

const CIRCLE = 'https://developers.circle.com/stablecoins/usdc-contract-addresses';
const USDT0 = 'https://docs.usdt0.to/technical-documentation/deployments';
const USDT0_DEV = 'https://docs.usdt0.to/technical-documentation/developer';
const COINBASE = 'https://www.coinbase.com/cbbtc';
const ETHENA = 'https://docs.ethena.fi/solution-design/key-addresses';
const BASE_DOCS = 'https://docs.base.org/base-chain/network-information/base-contracts';
const ETH_ORG = 'https://ethereum.org/en/wrapped-eth/';   // canonical WETH and "WETH contracts on other networks" links

// [family, chain name as written by the source, address, source]
const ROWS = [
  // Circle: mainnet USDC table (native USDC, not bridged USDC.e)
  ['USDC', 'Arbitrum', '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', CIRCLE],
  ['USDC', 'Avalanche C-Chain', '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E', CIRCLE],
  ['USDC', 'Base', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', CIRCLE],
  ['USDC', 'Celo', '0xcebA9300f2b948710d2653dD7B07f33A8B32118C', CIRCLE],
  ['USDC', 'Ethereum', '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', CIRCLE],
  ['USDC', 'HyperEVM', '0xb88339CB7199b77E23DB6E890353E22632Ba630f', CIRCLE],
  ['USDC', 'Ink', '0x2D270e6886d130D724215A266106e6832161EAEd', CIRCLE],
  ['USDC', 'Linea', '0x176211869cA2b568f2A7D4EE941E073a821EE1ff', CIRCLE],
  ['USDC', 'Monad', '0x754704Bc059F8C67012fEd69BC8A327a5aafb603', CIRCLE],
  ['USDC', 'Morph', '0xCfb1186F4e93D60E60a8bDd997427D1F33bc372B', CIRCLE],
  ['USDC', 'OP Mainnet', '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', CIRCLE],
  ['USDC', 'Pharos', '0xC879C018dB60520F4355C26eD1a6D572cdAC1815', CIRCLE],
  ['USDC', 'Plasma', '0x2d661C89D812261039AF9764eceaAee884f5F67F', CIRCLE],
  ['USDC', 'Plume', '0x222365EF19F7947e5484218551B56bb3965Aa7aF', CIRCLE],
  ['USDC', 'Polygon PoS', '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', CIRCLE],
  ['USDC', 'Sei', '0xe15fC38F6D8c56aF07bbCBe3BAf5708A2Bf42392', CIRCLE],
  ['USDC', 'Sonic', '0x29219dd400f2Bf60E5a23d13Be72B486D4038894', CIRCLE],
  ['USDC', 'Unichain', '0x078D782b760474a361dDA0AF3839290b0EF57AD6', CIRCLE],
  ['USDC', 'World Chain', '0x79A02482A880bCe3F13E09da970dC34dB4cD24D1', CIRCLE],
  ['USDC', 'X Layer', '0xB6CEceAB302E2E4948951eE7843FC24E92933061', CIRCLE],
  ['USDC', 'XDC', '0xfA2958CB79b0491CC627c1557F441eF849Ca8eb1', CIRCLE],
  ['USDC', 'ZKsync Era', '0x1d17CBcF0D6D143135aE902365D2E5e2A16538D4', CIRCLE],
  // USDT0 deployments page, rows labelled "Token"; Ethereum = the USDT the OFT adapter wraps (developer page USDT_ADDRESS)
  ['USDT', 'Ethereum', '0xdAC17F958D2ee523a2206206994597C13D831ec7', USDT0_DEV],
  ['USDT', 'Arbitrum One', '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', USDT0],
  ['USDT', 'Berachain', '0x779Ded0c9e1022225f8E0630b35a9b54bE713736', USDT0],
  ['USDT', 'Flare', '0xe7cd86e13AC4309349F30B3435a9d337750fC82D', USDT0],
  ['USDT', 'HyperEVM', '0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb', USDT0],
  ['USDT', 'Ink', '0x0200C29006150606B650577BBE7B6248F58470c1', USDT0],
  ['USDT', 'Mantle', '0x779Ded0c9e1022225f8E0630b35a9b54bE713736', USDT0],
  ['USDT', 'MegaETH', '0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb', USDT0],
  ['USDT', 'Monad', '0xe7cd86e13AC4309349F30B3435a9d337750fC82D', USDT0],
  ['USDT', 'Morph', '0xe7cd86e13AC4309349F30B3435a9d337750fC82D', USDT0],
  ['USDT', 'Optimism', '0x01bFF41798a0BcF287b996046Ca68b395DbC1071', USDT0],
  ['USDT', 'Plasma', '0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb', USDT0],
  ['USDT', 'Polygon PoS', '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', USDT0],
  ['USDT', 'Rootstock', '0x779dED0C9e1022225F8e0630b35A9B54Be713736', USDT0],
  ['USDT', 'Sei', '0x9151434b16b9763660705744891fA906F660EcC5', USDT0],
  ['USDT', 'Stable', '0x779Ded0c9e1022225f8E0630b35a9b54bE713736', USDT0],
  ['USDT', 'Tempo', '0x20C00000000000000000000014f22CA97301EB73', USDT0],
  ['USDT', 'Unichain', '0x9151434b16b9763660705744891fA906F660EcC5', USDT0],
  ['USDT', 'XLayer', '0x779Ded0c9e1022225f8E0630b35a9b54bE713736', USDT0],
  // Coinbase cbBTC page: token links for Ethereum, Base, Arbitrum (same address)
  ['CBBTC', 'Ethereum', '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf', COINBASE],
  ['CBBTC', 'Base', '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf', COINBASE],
  ['CBBTC', 'Arbitrum', '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf', COINBASE],
  // Ethena key addresses (Ethereum mainnet)
  ['USDE', 'Ethereum', '0x4c9edd5852cd905f086c759e8383e09bff1e68b3', ETHENA],
  // Base docs: WETH9 predeploy
  ['WETH', 'Base', '0x4200000000000000000000000000000000000006', BASE_DOCS],
  // ethereum.org wrapped-eth page: canonical WETH on mainnet and its list of other networks
  ['WETH', 'Ethereum', '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', ETH_ORG],
  ['WETH', 'Arbitrum', '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', ETH_ORG],
  ['WETH', 'Optimism', '0x4200000000000000000000000000000000000006', ETH_ORG],
];

// symbol (after lib/rewards-guard.mjs normSymbol) → family
export const FAMILY = Object.freeze({ USDC: 'USDC', USDT: 'USDT', USDT0: 'USDT', 'USD₮': 'USDT', 'USD₮0': 'USDT', CBBTC: 'CBBTC', USDE: 'USDE', WETH: 'WETH' });

export const CANON = Object.freeze(ROWS.map(([family, chain, address, source]) => Object.freeze({ family, chain, chain_id: CHAIN_IDS[chain] ?? null, address, source, checked_on: CANON_CHECKED_ON })));

const BY = new Map();
for (const r of CANON) {
  if (!r.chain_id) continue;
  const k = `${r.family}|${r.chain_id}`;
  if (!BY.has(k)) BY.set(k, new Set());
  BY.get(k).add(r.address.toLowerCase());
}

// 'match' | 'mismatch' | 'unknown' (no issuer row for that family on that chain) | 'not_major'
export function canonCheck(normSym, chainId, address) {
  const fam = FAMILY[normSym];
  if (!fam) return 'not_major';
  const set = BY.get(`${fam}|${chainId}`);
  if (!set) return 'unknown';
  return set.has(String(address || '').toLowerCase()) ? 'match' : 'mismatch';
}
