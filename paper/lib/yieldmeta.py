"""Protocol knowledge base: accrual frequency, exit delay, costs, risk tier, URL.
exit_days = worst-case native exit time in normal conditions (days). Fast-exit via DEX swap noted separately.
risk: 1 (blue-chip, battle-tested) .. 5 (new/opaque/high leverage). Edit as facts change."""

# accrual codes: block (per-block/slot interest), hourly, 8h, daily, weekly, maturity
PROJECTS = {
 "aave-v3":      dict(cat="스테이블 렌딩", accrual="block", exit_days=0, exit_note="즉시 (이용률 100% 시 대기)", risk=1, url="https://app.aave.com", sc="Aave v3, 감사 다수"),
 "aave-v4":      dict(cat="스테이블 렌딩", accrual="block", exit_days=0, exit_note="즉시 (이용률 의존)", risk=2, url="https://app.aave.com", sc="v4 신규 코드"),
 "compound-v3":  dict(cat="스테이블 렌딩", accrual="block", exit_days=0, exit_note="즉시", risk=1, url="https://app.compound.finance", sc="Compound III"),
 "sparklend":    dict(cat="스테이블 렌딩", accrual="block", exit_days=0, exit_note="즉시", risk=1, url="https://app.spark.fi/markets", sc="Aave v3 포크, Sky 계열"),
 "spark-savings":dict(cat="이자형 스테이블", accrual="block", exit_days=0, exit_note="즉시 (sUSDS/sUSDC 상환)", risk=1, url="https://app.spark.fi/savings", sc="Sky Savings Rate"),
 "sky-lending":  dict(cat="이자형 스테이블", accrual="block", exit_days=0, exit_note="즉시", risk=1, url="https://app.sky.money", sc="Sky(구 Maker) SSR, sUSDS"),
 "sdai":         dict(cat="이자형 스테이블", accrual="block", exit_days=0, exit_note="즉시", risk=1, url="https://app.spark.fi/savings", sc="Maker DSR"),
 "morpho-blue":  dict(cat="스테이블 렌딩(볼트)", accrual="block", exit_days=0, exit_note="즉시 (볼트 유동성 의존)", risk=2, url="https://app.morpho.org", sc="Morpho + 큐레이터(담보 선택) 리스크"),
 "morpho-v1":    dict(cat="스테이블 렌딩(볼트)", accrual="block", exit_days=0, exit_note="즉시 (볼트 유동성 의존)", risk=2, url="https://app.morpho.org", sc="Morpho + 큐레이터 리스크"),
 "euler-v2":     dict(cat="스테이블 렌딩", accrual="block", exit_days=0, exit_note="즉시", risk=2, url="https://app.euler.finance", sc="Euler v2 (2023 해킹 이력 후 재출시)"),
 "fluid-lending":dict(cat="스테이블 렌딩", accrual="block", exit_days=0, exit_note="즉시 (출금 한도 점진 확대)", risk=2, url="https://fluid.io/lending", sc="Instadapp Fluid"),
 "kamino-lend":  dict(cat="스테이블 렌딩", accrual="block", exit_days=0, exit_note="즉시", risk=2, url="https://app.kamino.finance", sc="Solana Kamino"),
 "jupiter-lend": dict(cat="스테이블 렌딩", accrual="block", exit_days=0, exit_note="즉시", risk=2, url="https://jup.ag/lend", sc="Fluid 기반 Solana 렌딩"),
 "ethena-usde":  dict(cat="델타뉴트럴(펀딩)", accrual="8h", exit_days=7, exit_note="네이티브 쿨다운 7일 / DEX 스왑 즉시(~0.05%)", risk=3, url="https://app.ethena.fi", sc="펀딩 음전환·거래소·커스터디 리스크", fast_swap_pct=0.05),
 "pendle-v2":    dict(cat="Pendle PT 고정", accrual="maturity", exit_days=0, exit_note="만기 전 AMM 매도 즉시(슬리피지)", risk=3, url="https://app.pendle.finance/trade/markets", sc="Pendle + 기초자산 리스크", swap_pct=0.15),
 "maple":        dict(cat="크레딧(기관대출)", accrual="block", exit_days=30, exit_note="출금 큐: 보통 1–2일, 최대 30일", risk=3, url="https://app.maple.finance", sc="기관 차입자 신용 리스크"),
 "ondo-yield-assets": dict(cat="RWA 국채", accrual="daily", exit_days=40, exit_note="KYC 민팅·상환(민팅 후 보유기간), DEX 유동성 얇음", risk=2, url="https://ondo.finance/usdy", sc="미국 국채 담보, 발행사 리스크"),
 "blackrock-buidl": dict(cat="RWA 국채", accrual="daily", exit_days=99, exit_note="기관 KYC, 최소 $5M", risk=1, url="https://securitize.io", sc="기관 전용"),
 "circle-usyc":  dict(cat="RWA 국채", accrual="daily", exit_days=99, exit_note="기관 KYC 전용", risk=1, url="https://usyc.hashnote.com", sc="기관 전용"),
 "invesco-ustb": dict(cat="RWA 국채", accrual="daily", exit_days=99, exit_note="기관 KYC 전용", risk=1, url="https://superstate.co", sc="기관 전용"),
 "usual-usd0":   dict(cat="이자형 스테이블", accrual="weekly", exit_days=99, exit_note="USD0++ 락업/조기상환 페널티", risk=4, url="https://usual.money", sc="2025 디페그 이력"),
 "usd-ai":       dict(cat="크레딧(GPU 대출)", accrual="daily", exit_days=30, exit_note="sUSDai 출금 큐(장기)", risk=4, url="https://usd.ai", sc="신규, GPU 담보 신용"),
 "falcon-finance":dict(cat="델타뉴트럴(펀딩)", accrual="daily", exit_days=7, exit_note="USDf 상환 쿨다운 7일", risk=4, url="https://app.falcon.finance", sc="신규 합성 달러"),
 "frax":         dict(cat="이자형 스테이블", accrual="weekly", exit_days=0, exit_note="즉시", risk=3, url="https://frax.com", sc="sfrxUSD"),
 "yearn-finance":dict(cat="오토컴파운드 볼트", accrual="daily", exit_days=0, exit_note="즉시 (일부 출금 수수료)", risk=2, url="https://yearn.fi/v3", sc="Yearn v3 전략 리스크"),
 "beefy":        dict(cat="오토컴파운드 볼트", accrual="daily", exit_days=0, exit_note="즉시 (LP는 IL)", risk=3, url="https://app.beefy.com", sc="볼트+기초 DEX 리스크"),
 "convex-finance":dict(cat="오토컴파운드 볼트", accrual="weekly", exit_days=0, exit_note="즉시 (Curve LP)", risk=2, url="https://www.convexfinance.com", sc="Curve LP 디페그"),
 "curve-dex":    dict(cat="스테이블 LP", accrual="block", exit_days=0, exit_note="즉시 (LP 출금 슬리피지)", risk=2, url="https://curve.fi", sc="스테이블 디페그"),
 "lista-lending":dict(cat="스테이블 렌딩", accrual="block", exit_days=0, exit_note="즉시", risk=3, url="https://lista.org/lending", sc="BNB체인 Morpho 포크"),
 "lido":         dict(cat="LST", accrual="daily", exit_days=7, exit_note="출금 큐 1–5일+ / DEX 스왑 즉시", risk=1, url="https://stake.lido.fi", sc="ETH 가격 노출"),
 "jito-liquid-staking": dict(cat="LST", accrual="daily", exit_days=3, exit_note="언스테이크 1에폭(2–3일) / 스왑 즉시", risk=2, url="https://www.jito.network", sc="SOL 가격 노출"),
}

GAS_USD = {"Ethereum": 3.0}   # per tx, rough; other chains default below
GAS_DEFAULT = 0.05
TX_ROUNDTRIP = 3              # approve + deposit + withdraw

ACCRUAL_KO = {"block": "블록마다(실시간)", "hourly": "1시간", "8h": "8시간", "daily": "매일", "weekly": "매주", "maturity": "만기 일시(가격으로 실시간 반영)"}
ACCRUAL_BONUS = {"block": 1.0, "hourly": 1.0, "8h": 0.7, "daily": 0.5, "weekly": 0.0, "maturity": 0.0}

# CeFi flexible earn: static notes; live rates fetched where a public endpoint exists.
CEFI = [
 dict(venue="OKX Simple Earn(USDT)", asset="USDT", src="okx", ccy="USDT", accrual="hourly", exit="즉시", fiu="미신고(한국 이용자 대상 영업 불가)", risk=3, url="https://www.okx.com/earn/simple-earn"),
 dict(venue="OKX Simple Earn(USDC)", asset="USDC", src="okx", ccy="USDC", accrual="hourly", exit="즉시", fiu="미신고", risk=3, url="https://www.okx.com/earn/simple-earn"),
 dict(venue="Binance Simple Earn Flexible(USDT)", asset="USDT", src="binance", ccy="USDT", accrual="daily", exit="즉시", fiu="미신고(2021 한국어 서비스 종료)", risk=3, url="https://www.binance.com/en/simple-earn"),
 dict(venue="Binance Simple Earn Flexible(USDC)", asset="USDC", src="binance", ccy="USDC", accrual="daily", exit="즉시", fiu="미신고", risk=3, url="https://www.binance.com/en/simple-earn"),
 dict(venue="Upbit 스테이킹(SOL)", asset="SOL", src="static", apy=5.0, accrual="daily", exit="언스테이킹 2–3일", fiu="FIU 신고 사업자 ✅", risk=2, url="https://www.upbit.com/staking/items", note="2026-09 기준 약 5%(주간 갱신), 가격 노출"),
 dict(venue="Upbit 스테이킹(ETH)", asset="ETH", src="static", apy=2.5, accrual="daily", exit="언스테이킹 4일–2주+ (대기열)", fiu="FIU 신고 사업자 ✅", risk=2, url="https://www.upbit.com/staking/items", note="약 2.5%, 출금 대기 7일 초과 가능"),
 dict(venue="Bithumb 스테이킹(SOL 자유형)", asset="SOL", src="static", apy=None, accrual="daily", exit="자유형(언스테이킹 대기 있음)", fiu="FIU 신고 사업자 ✅", risk=2, url="https://www.bithumb.com/react/staking", note="요율은 앱에서 확인"),
]
