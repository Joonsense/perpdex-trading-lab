# perpdex-trading-lab

한국어 · [English](README.md)

무기한 선물 DEX·CEX(Hyperliquid, Lighter, Extended, Pacifica, Binance, Bybit 등)용 로컬 연구·모의거래 실험실입니다. 호가와 펀딩을 지켜보고, 기회를 모두 기록하고, 전략을 모의로 돌린 뒤, 미리 정해 둔 규칙으로 판정해서 통과한 것만 실거래 후보가 됩니다. 전부 내 컴퓨터에서 돌고 `127.0.0.1` 에만 붙습니다.

> **이 저장소에는 키·지갑·거래 기록이 들어 있지 않습니다.** 모든 엔진은 모의(paper) 또는 건조(dry) 모드로 시작합니다. 실주문 경로는 코드에 있지만 직접 켜기 전에는 꺼져 있고, 그 앞에 정지 스위치가 두 겹 있습니다. 연구용 소프트웨어이며 투자 조언이 아니고, 어떤 보증도 없습니다(MIT).

## 구성

| 폴더 | 언어 | 하는 일 |
|---|---|---|
| `fc/` | Node.js 22.5+ | 본체: 기회 엔진, 펄스 감시, 전략 판정판, 모의 데스크, 거래소 간 차익 모의 봇, 펀딩 캐리 모의 엔진, 단타 연구, 터미널 화면(TUI), 로컬 웹 터미널 |
| `fc/scripts/fcexec/` | Python (uv) | 거래소별 주문 사이드카. 실거래 모드를 켰을 때만 호출. 키는 환경변수나 macOS 키체인에서만 |
| `fc/scripts/fcquant/` | Python | 오프라인 퀀트 연구(바이낸스 체결 수집, 이벤트 연구, 횡단면, 메이커 집계) |
| `paper/` | Python 3.11+ | 독립된 두 번째 모의 실험실: 청산 페이드, OI 스퀴즈, 전략 동물원(19종), 모의 지갑, 학습·판정 루프, 대시보드 |
| `tools/` | Node.js | `ansi2html.mjs`: TUI 한 화면을 아래 스크린샷으로 바꾸는 도구 |

## 스크린샷

**전략 판정판** (`npm run tui -- --tab board`): 전략마다 과거 bp, 앞으로(전진) bp, 판정까지 남은 건수.

![판정판](docs/screenshots/tui-board.png)

**모의 데스크** (`--tab desk`): 거래소별 모의 계좌, 최소 주문 금액 때문에 놓친 거래, 거래소 간 가격차 실시간 묶음, 예산 사다리.

![모의 데스크](docs/screenshots/tui-desk.png)

**포인트·캐리** (`--tab farm`): 모의 거래량 파밍과 펀딩 캐리, 스프레드 비용 뺀 순손익.

![포인트·캐리](docs/screenshots/tui-farm.png)

**거래소 간 차익** (`npm run arb-tui`): 차익 모의 봇이 지금 보고 있는 것.

![차익 TUI](docs/screenshots/tui-arb.png)

## 빠른 시작

```bash
git clone <이 저장소> && cd perpdex-trading-lab/fc
npm install                      # 의존성 하나: postgres
npm test                         # 테스트 파일 80개, 전부 오프라인, 임시 데이터 폴더 사용

# 1. 거래소 간 차익 모의 봇 시작 (공개 WebSocket 호가, 키 필요 없음)
node scripts/fcarb/run.mjs --for 600       # 10분; --for 빼면 계속 돈다
npm run arb-tui                            # 보기 (키: 1..6 화면, tab, c, m, j/k, q)

# 2. 로컬 웹 터미널(읽기 전용)과 메인 TUI
npm run terminal                           # http://127.0.0.1:8749  (/opps /board /live /carry /farm /money ...)
npm run tui                                # 다른 셸에서; 또는 npm run tui -- --once --tab board
```

데이터는 기본으로 `~/.perpdex-lab/<엔진>` 에 쌓입니다. 바꾸려면 [`.env.example`](.env.example) 의 변수를 쓰세요(`fc/.env` 로 복사, 필요한 스크립트는 `node --env-file=.env` 로 실행).

### TUI 탭

| 키 | 탭 | 키 | 탭 |
|---|---|---|---|
| 1 | 한눈에 | 6 | 사전 검증 |
| 2 | 판정판 | 7 | 포지션 |
| 3 | 데스크 | 8 | 일지 |
| 4 | 운영 | 9 | 거래소·검사 |
| 5 | 포인트·캐리 | 0 | 실거래 장부 |
| m | 돈 계산 | | |

키: `↑↓ jk` 이동, `Enter` 상세, `f` 상태 필터, `s` 정렬, `/` 찾기, `r` 새로고침, `a` 자동 새로고침, `q` 끝. `--once` 는 한 화면만 찍고 끝나서 파이프나 SSH 에서도 됩니다.

### 다른 엔진

| 명령 | 내용 |
|---|---|
| `node --env-file=.env scripts/fcopp/run.mjs scan [--offline]` | 시간별 기회 스캔 1회 (시장 데이터가 든 `DATABASE_URL` 필요) |
| `node --env-file=.env scripts/fcopp/run.mjs replay` | 고정 규칙으로 과거 모의 재생 |
| `node scripts/fcopp/pulse.mjs --once` | 펄스 한 번, 읽기 전용 |
| `node --env-file=.env scripts/fcpaper/run.mjs forward` | 펀딩 캐리 모의 엔진 1회 (`--loop` 면 매시) |
| `node scripts/fcpaper/server.mjs` | 캐리 대시보드 단독 실행 :8747 |
| `node scripts/fcopp/dir.mjs show` | 방향성 경로: 모드, 게이트, 신호, 장부 |

시간별 스캔은 캔들·펀딩·미결제약정이 든 Postgres 테이블을 읽습니다. 그 수집기는 이 저장소에 없습니다. 차익 봇, TUI, 펄스, paper 모듈은 없어도 돕니다.

### paper/ 모듈

```bash
cd paper
uv venv && uv pip install -r requirements.txt
./run_tests.sh                            # 551 통과, 2 건너뜀 (돌고 있는 루프의 상태 파일 필요)
.venv/bin/python bin/paper_dashboard.py   # http://127.0.0.1:8062
```

루프별 설명은 [paper/README.md](paper/README.md). `bin/install_paper_job.sh` 로 루프를 macOS launchd 잡으로 올릴 수 있고, `paper/**/*.plist.template` 의 `__REPO__` 는 저장소 경로로 바뀝니다.

## 안전장치

| 층 | 하는 일 |
|---|---|
| 기본 모의 | `fcarb`, `fcpaper`, `paper/` 는 키를 읽지 않고 주문을 보내지 않음 |
| 모드 스위치 | 실거래 경로는 승인 메모와 시각을 붙인 명시적 `mode live` 가 있어야 켜짐 (`scripts/fcopp/dir.mjs mode live --owner "..." --at <ISO>`), 아니면 dry 로 돌아감 |
| STOP 파일 | `<FCOPP_DIR>/dir_exec.STOP`, `exec.STOP`, `vf4_live.STOP`, `volfarm_live.STOP`, `gaplive.STOP`: 있으면 그 러너는 새 진입 없음. TUI 머리줄에 빨간색으로 표시 |
| KILL 파일 | `~/.perpdex-lab/KILL` (또는 `FC_KILL_FILE`): 주문 사이드카가 포지션 줄이기(reduce only) 말고는 전부 거절 |
| 키 | macOS 키체인(계정 `fcvenue`, 서비스 `fcvenue-<거래소>-mainnet`) 또는 저장소 밖 `chmod 600` 파일, [docs/trade.env.example](docs/trade.env.example) 참고. git·명령줄 인자·로그에 절대 안 남김 |

그래도 실거래를 켠다면: 출금이 막힌 거래 전용(에이전트·API 지갑) 키만 쓰고, 아주 작게 시작하고, 잃을 각오를 하세요. 위 판정판에서 대부분의 전략이 "지켜봄"이나 실패로 남아 있는 것이 이 판정판이 있는 이유입니다.

## 테스트

```bash
cd fc && npm test                                   # 파일마다 node --test, FCOPP_DIR 은 임시 폴더
cd paper && ./run_tests.sh
```

## 라이선스

MIT, [LICENSE](LICENSE) 참고. 포함된 글꼴(Geist, Inter, Source Serif 4)은 SIL Open Font License, `fc/assets/fonts/*OFL*` 참고.
