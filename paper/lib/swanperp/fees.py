"""Base-tier taker fees (fraction of notional) per venue, matching swan.com venue table.
Variational quotes already embed its spread, fee is 0."""
TAKER = {
    "hyperliquid": 0.00045,
    "lighter": 0.0,
    "extended": 0.00025,
    "variational": 0.0,
    "pacifica": 0.0004,
    "bybit": 0.00055,
    "dydx": 0.0005,
    # base (VIP0 / non-token-discount) taker, public fee pages, checked 2026-10-20; verify before real use
    "binance": 0.0005,   # binance.com/en/fee/futureFee  USDM regular 0.0500%
    "okx": 0.0005,       # okx.com/fees  perps Regular Lv1 taker 0.050%
    "bitget": 0.0006,    # bitget.com/fee  futures taker 0.06%
    "gate": 0.0005,      # gate.com/fee  futures VIP0 taker 0.05%
    "mexc": 0.0002,      # mexc.com/fee  futures taker 0.02%
    "kucoin": 0.0006,    # api contracts/active takerFeeRate 0.0006
    "htx": 0.0005,       # htx.com/fee  USDT-M taker 0.05%
    "aster": 0.00035,    # docs.asterdex.com fees  Pro taker 0.035%
    "paradex": 0.0002,   # docs.paradex.trade  API taker 0.02% (UI retail 0%)
    "grvt": 0.00045,     # grvt.io fees  taker 0.045% (estimate)
    "apex": 0.0005,      # apex.exchange fees  omni taker 0.05%
}
LABEL = {
    "hyperliquid": "Hyperliquid", "lighter": "Lighter", "extended": "Extended", "variational": "Variational",
    "pacifica": "Pacifica", "bybit": "Bybit", "dydx": "dYdX", "binance": "Binance", "okx": "OKX", "bitget": "Bitget", "gate": "Gate", "mexc": "MEXC", "kucoin": "KuCoin", "htx": "HTX", "aster": "Aster", "paradex": "Paradex", "grvt": "GRVT", "apex": "ApeX",
}

# Where each base-tier taker figure above was read (owner 2026-10-20: fees table keeps the source and the check date).
SOURCE = {
    "binance": "https://www.binance.com/en/fee/futureFee", "okx": "https://www.okx.com/fees",
    "bitget": "https://www.bitget.com/fee", "gate": "https://www.gate.com/fee", "mexc": "https://www.mexc.com/fee",
    "kucoin": "https://api-futures.kucoin.com/api/v1/contracts/active", "htx": "https://www.htx.com/fee",
    "paradex": "https://docs.paradex.trade", "apex": "https://apex.exchange", "dydx": "https://docs.dydx.xyz",
    "aster": "https://docs.asterdex.com", "grvt": "https://grvt.io",
}
CHECKED_ON = "2026-10-20"
