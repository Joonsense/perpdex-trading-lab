"""Base-tier taker fees (fraction) per venue. Paradex retail UI is zero-fee; API taker tier used conservatively."""
TAKER = {"hyperliquid": 0.00045, "lighter": 0.0, "aster": 0.0004, "dydx": 0.0005,
         "paradex": 0.0002, "pacifica": 0.0004, "orderly": 0.0005}
