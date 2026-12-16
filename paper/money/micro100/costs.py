"""Cost assumptions for a $100 live-later book (ESTIMATES, verify before real use; checked 2026-10-20).
MIN_NOTIONAL: per-order min (USD) where not derivable from API contract size. WITHDRAW: USDC withdraw fee to Arbitrum (USD).
MAKER: base maker fee. GAS: per on-chain tx USD."""
MIN_NOTIONAL = dict(hyperliquid=10, lighter=10, extended=10, variational=1, pacifica=10, bybit=5, dydx=1, aster=5, paradex=10, grvt=10, apex=10,
                    bitget=5, binance=5)   # binance/okx/gate/mexc/kucoin/htx overridden by API contract size where available
WITHDRAW = dict(hyperliquid=1.0, lighter=0.0, extended=0.5, variational=0.5, pacifica=1.0, dydx=0.5, aster=0.5, paradex=0.5, grvt=0.5, apex=1.0,
                bybit=1.0, binance=0.8, okx=0.6, bitget=1.0, gate=1.0, mexc=1.0, kucoin=1.0, htx=1.0)
MAKER = dict(hyperliquid=0.00015, lighter=0.0, extended=0.0, variational=0.0, pacifica=0.00015, bybit=0.0002, dydx=0.0001, binance=0.0002, okx=0.0002,
             bitget=0.0002, gate=0.0002, mexc=0.0, kucoin=0.0002, htx=0.0002, aster=0.0001, paradex=0.0, grvt=-0.0001, apex=0.0002)
GAS = {"Arbitrum": 0.03, "Base": 0.02, "Solana": 0.005, "Hyperliquid L1": 0.0, "HyperEVM": 0.02}
DEPOSIT_GAS = 0.05   # Arbitrum USDC deposit to a DEX perp venue (approve+deposit), per venue
NO_KYC_DEX = {"hyperliquid", "lighter", "extended", "variational", "pacifica", "dydx", "aster", "paradex", "grvt", "apex"}
