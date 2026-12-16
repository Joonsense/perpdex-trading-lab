import os, sys
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path[:0] = [ROOT, os.path.join(ROOT, "celo"), os.path.join(ROOT, "celo", "scripts")]
os.environ.update(CELO_NETWORK="celo-sepolia", SETTLE_MODE="none", PAY_TO="0x000000000000000000000000000000000000dEaD")
os.environ.pop("CELO_ALLOW_MAINNET", None)
