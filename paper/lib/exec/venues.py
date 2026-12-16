"""Every place SWAN can trade or park money, in one table, so a strategy, a wallet and an executor speak the same names.

kind        perp_dex  on-chain order book perps (Hyperliquid, Lighter, Extended, Pacifica, Paradex)
            perp_cex  exchange perps (Binance, OKX, Bybit)
            cex_spot  exchange spot
            dex_spot  on-chain swaps (aggregator quote, signed by the wallet)
            yield     on-chain deposits (lending / vaults), signed on a hardware wallet (owner 2026-10-20)
            tradfi    brokerage (stocks, ETFs)
live        who sends a real order for this venue. Nothing in swan-paper does: swan-paper writes order intents and runs them
            in paper / shadow; a live route is an outside executor with the owner's own keys and the owner's approval.
              swan         SWAN Trading OS (~/swan): HL agent key (no withdrawal), Lighter, Pacifica, Binance
              exec_bridge  SWAN exec_bridge: approve requests, signed on the hardware wallet by owner
              toss         toss-momentum (Toss Securities API)
              none         not connected yet
track       how a real account is read without keys: public = by address from the venue's public API;
            key = needs a read-only API key owner registers himself; none = not yet.
"""
from __future__ import annotations

LIVE = False

VENUES = {
    "hyperliquid": dict(kind="perp_dex", chain="Hyperliquid L1", label="Hyperliquid", live="swan", track="public", shadow=True,
                        id_field="address", note="체결·포지션·잔고 모두 주소로 공개 조회"),
    "lighter":     dict(kind="perp_dex", chain="Lighter (zk, Ethereum)", label="Lighter", live="swan", track="public", shadow=True,
                        id_field="l1_address", note="L1 주소로 계정 번호·포지션 공개 조회"),
    "extended":    dict(kind="perp_dex", chain="Starknet", label="Extended", live="none", track="key", shadow=True,
                        id_field="api_ref", note="계정 조회는 API 키 필요, 포인트 시즌 진행"),
    "pacifica":    dict(kind="perp_dex", chain="Solana", label="Pacifica", live="swan", track="public", shadow=False,
                        id_field="address", note="SWAN 연결 있음, 호가 그림자는 아직"),
    "paradex":     dict(kind="perp_dex", chain="Starknet appchain", label="Paradex", live="none", track="key", shadow=True,
                        id_field="api_ref", note=""),
    "binance":     dict(kind="perp_cex", chain=None, label="Binance 선물", live="swan", track="key", shadow=True,
                        id_field="api_ref", note="읽기 전용 키를 운영자 가 직접 등록해야 추적"),
    "okx":         dict(kind="perp_cex", chain=None, label="OKX 스왑", live="none", track="key", shadow=True,
                        id_field="api_ref", note="수량은 계약(ctVal) 단위, 장부는 기초자산 수량으로 환산"),
    "bybit":       dict(kind="perp_cex", chain=None, label="Bybit 선물", live="none", track="key", shadow=False,
                        id_field="api_ref", note="호가 수집기 없음"),
    "binance_spot": dict(kind="cex_spot", chain=None, label="Binance 현물", live="none", track="key", shadow=False, id_field="api_ref", note=""),
    "evm_dex":     dict(kind="dex_spot", chain="EVM", label="EVM 스왑", live="exec_bridge", track="public", shadow=False,
                        id_field="address", note="견적·서명은 지갑, 승인 요청까지만 자동"),
    "evm_yield":   dict(kind="yield", chain="EVM", label="온체인 예치", live="exec_bridge", track="public", shadow=False,
                        id_field="address", note="swan 예치 지도·스캠 검사 → exec_bridge 승인 요청 → 하드웨어 지갑 서명"),
    "toss":        dict(kind="tradfi", chain=None, label="토스증권", live="toss", track="key", shadow=False,
                        id_field="api_ref", note="미국주식 모멘텀 (별도 시스템)"),
}
KIND_LABEL = dict(perp_dex="PerpDEX", perp_cex="Perp CEX", cex_spot="CEX 현물", dex_spot="DEX 현물", yield_="예치", tradfi="전통 금융")
KIND_LABEL["yield"] = "예치"


def venue(v: str) -> dict:
    if v not in VENUES: raise KeyError(f"unknown venue {v}")
    return VENUES[v]
