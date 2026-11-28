[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Masque999/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/Masque999/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

# Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins

A paper-trading bot for the make.fun bounty. It trades only paper money on
the house's 6-hour pump.fun replay: no real funds, no real coins, no network.

Strategy, in one line: buy only the strong starters (new coins already
+25% over their creation price with real reserves and buy-dominant flow),
small (max 0.10 SOL a coin, max 5 open positions), and get out fast
(+20% take profit, -12% stop, flat after 150 slots) — except a coin whose
real reserves pass 10 SOL, which is a runner: ride it to +100% or breakeven
instead of scalping it.

Entry: `main.ts` (Node 22, runs as-is: `node main.ts`). The bot speaks
agent-fun/replay/v2 on stdin/stdout through `vendor/makefun-bot.ts`
(the kit's SDK, copied verbatim).

Built for the [make.fun bounty](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532).
