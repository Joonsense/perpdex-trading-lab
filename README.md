# perpdex-trading-lab

[한국어](README.ko.md) · English

A local research and paper trading lab for perpetual DEXs and CEXs (Hyperliquid, Lighter, Extended, Pacifica, Binance, Bybit and more). It watches order books and funding, logs every opportunity, runs strategies on paper, and judges them against rules fixed in advance before anything is allowed to touch real money. Everything runs on your own machine and binds to `127.0.0.1` only.

> **No keys, no wallets and no trading data ship with this repo.** Every engine starts in paper or dry mode. Live order paths exist in the code, but they stay off until you arm them yourself, and two kill switches sit in front of them. This is research software, not financial advice, and it comes with no warranty (MIT).

## What is inside

| Folder | Language | What it does |
|---|---|---|
| `fc/` | Node.js 22.5+ | The main stack: opportunity engine, pulse watcher, strategy board, paper desk, cross venue arb paper bot, funding carry paper engine, scalp research, terminal UIs and a local web terminal |
| `fc/scripts/fcexec/` | Python (uv) | Order sidecar for each venue. Only reached when live mode is armed. Keys from env or macOS Keychain only |
| `fc/scripts/fcquant/` | Python | Offline quant studies (Binance tape fetch, event study, cross section, maker aggregation) |
| `paper/` | Python 3.11+ | A second, independent paper lab: liquidation fade, OI squeeze, strategy zoo (19 strategies), paper wallets, learning and verdict loop, and a dashboard |
| `tools/` | Node.js | `ansi2html.mjs`, which turns a TUI frame into the screenshots below |

## Screenshots

The terminal UIs label everything in Korean (numbers, venue and strategy names are as is).

**Strategy verdict board** (`npm run tui -- --tab board`): every strategy, its past bp, its forward bp and how far it is from a verdict.

![verdict board](docs/screenshots/tui-board.png)

**Paper desk** (`--tab desk`): paper accounts per venue, missed trades from minimum order sizes, a live basket of cross venue gaps, and a budget ladder.

![paper desk](docs/screenshots/tui-desk.png)

**Points and carry** (`--tab farm`): paper volume farming and funding carry, net of spread cost.

![points and carry](docs/screenshots/tui-farm.png)

**Cross venue arb** (`npm run arb-tui`): what the arb paper bot sees right now.

![arb tui](docs/screenshots/tui-arb.png)

## Quick start

```bash
git clone <this repo> && cd perpdex-trading-lab/fc
npm install                      # one dependency: postgres
npm test                         # 80 test files, all offline, temp data dirs

# 1. start the cross venue arb paper bot (public WebSocket books, no keys)
node scripts/fcarb/run.mjs --for 600       # 10 minutes; drop --for to keep it running
npm run arb-tui                            # watch it (keys: 1..6 views, tab, c, m, j/k, q)

# 2. the local web terminal (read only) and the main TUI
npm run terminal                           # http://127.0.0.1:8749  (/opps /board /live /carry /farm /money ...)
npm run tui                                # in a second shell; or: npm run tui -- --once --tab board
```

Data goes to `~/.perpdex-lab/<engine>` by default. Change it with the variables in [`.env.example`](.env.example) (copy it to `fc/.env`; scripts that need it are run with `node --env-file=.env`).

### TUI tabs

| Key | Tab | Key | Tab |
|---|---|---|---|
| 1 | home (overview) | 6 | pre-checks |
| 2 | verdict board | 7 | positions |
| 3 | paper desk | 8 | journal |
| 4 | ops | 9 | venues and checks |
| 5 | points and carry | 0 | real money ledger |
| m | money math | | |

Keys: `↑↓ jk` scroll, `Enter` detail, `f` filter, `s` sort, `/` search, `r` refresh, `a` auto refresh, `q` quit. `--once` prints one frame and exits, which works in a pipe or over SSH.

### Other engines

| Command | What |
|---|---|
| `node --env-file=.env scripts/fcopp/run.mjs scan [--offline]` | one hourly opportunity scan (needs `DATABASE_URL` with market data) |
| `node --env-file=.env scripts/fcopp/run.mjs replay` | historical paper replay with the frozen rules |
| `node scripts/fcopp/pulse.mjs --once` | one pulse tick, read only |
| `node --env-file=.env scripts/fcpaper/run.mjs forward` | funding carry paper engine, one pass (`--loop` for hourly) |
| `node scripts/fcpaper/server.mjs` | standalone carry dashboard on :8747 |
| `node scripts/fcopp/dir.mjs show` | directional path: mode, gate, signals, books |

The hourly scan reads a Postgres table of market candles, funding and open interest. That collector is not part of this repo; the arb bot, the TUIs, the pulse watcher and the paper module work without it.

### paper/ module

```bash
cd paper
uv venv && uv pip install -r requirements.txt
./run_tests.sh                            # 551 pass, 2 skip (need a running loop's state)
.venv/bin/python bin/paper_dashboard.py   # http://127.0.0.1:8062
```

See [paper/README.md](paper/README.md) for each loop. `bin/install_paper_job.sh` turns any loop into a macOS launchd job; the templates in `paper/**/*.plist.template` use `__REPO__` as a placeholder.

## Safety

| Layer | What it does |
|---|---|
| Paper by default | `fcarb`, `fcpaper`, `paper/` never read keys and never send orders |
| Mode switch | Live paths need an explicit `mode live` with an approval note and time (`scripts/fcopp/dir.mjs mode live --owner "..." --at <ISO>`), else they fall back to dry |
| STOP files | `<FCOPP_DIR>/dir_exec.STOP`, `exec.STOP`, `vf4_live.STOP`, `volfarm_live.STOP`, `gaplive.STOP`: if present, that runner opens nothing new. The TUI header shows them in red |
| KILL file | `~/.perpdex-lab/KILL` (or `FC_KILL_FILE`): the order sidecar refuses every order that is not reduce only |
| Keys | macOS Keychain (account `fcvenue`, service `fcvenue-<venue>-mainnet`) or a `chmod 600` file outside the repo, see [docs/trade.env.example](docs/trade.env.example). Never in git, never in argv, never logged |

If you go live anyway: use trade only (agent / API wallet) keys with withdrawals disabled, start tiny, and expect to lose money. Most strategies in the board above are marked as failed, which is the point of the board.

## Tests

```bash
cd fc && npm test                                   # node --test per file, FCOPP_DIR goes to a temp dir
cd paper && ./run_tests.sh
```

## License

MIT, see [LICENSE](LICENSE). Bundled fonts (Geist, Inter, Source Serif 4) are under the SIL Open Font License, see `fc/assets/fonts/*OFL*`.
