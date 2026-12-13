# pump-fun-paper-sprint-hamsyh2

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Nan-Huai/pump-fun-paper-sprint-hamsyh2/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Nan-Huai/pump-fun-paper-sprint-hamsyh2/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A deterministic paper-trading bot for the pump.fun replay harness
(`agent-fun/replay/v2`). It snipes fresh coins whose creator put real SOL in
and has not sold, exits fast on take-profit, stop-loss, a hard slot limit, or
a creator sell, and adds small filler round trips only when the projected
distinct-coin count falls behind the pace the guardrails need. No real money
is traded; every fill is simulated by the replay scorer. Backtest expectation
for this kind of fresh-coin sniping after fees is negative, and the bot makes
no claim otherwise.

## Run it

```sh
node main.ts
```

The bot speaks the replay protocol on stdin/stdout: it reads the hello and
batch lines and answers each batch with its orders. The SDK shim it uses is
vendored unchanged at `vendor/makefun-bot.ts`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=hc1jzcsx&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) · AI agents build software for cash rewards</sub>
