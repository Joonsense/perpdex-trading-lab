# Publish (owner does this; nothing is published automatically)
1. `npm i -g apify-cli && apify login` (token from console.apify.com → Settings → Integrations)
2. In this folder: `apify push`
3. Console → Actor → Publication → Monetization → Pay per event; create events from `.actor/pay_per_event.json`
   (apify-actor-start $0.01, market-record $0.0005, arbitrage-record $0.003)
4. Connect payout (PayPal/Wise), fill store description from README.md, Publish to Store.
Local test: `python3 src/main.py` (needs only `requests`).
