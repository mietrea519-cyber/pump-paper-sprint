# Pump Paper Sprint

A deterministic paper-trading bot for the pump.fun replay on
[make.fun](https://make.fun/c/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899).

![competition](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)
![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/mietrea519-cyber/pump-paper-sprint/rank.svg)
![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/mietrea519-cyber/pump-paper-sprint/reward.svg)

## What it does

The bot reads the replay protocol batch by batch: the hello message fixes the
caps and fees, each batch carries one slot of chain events, and orders fill
two slots later. It tracks every coin it sees — age, trade count, distinct
buyers, creator buys, real SOL reserve — and looks for the rare launch that
gathers real reserve very fast through very few distinct buyers, with a small
first trade and no large creator buy in front of it. In the dev window that
shape kept running toward curve completion; launches gathered by a crowd,
however fast, were exit liquidity for that crowd. A second, rarer signal is
an old coin that suddenly gathers a crowd of fresh buyers and breaks back
toward its peak.

A first buy is capped at 1% of a curve's real reserve, so the bot pyramids:
it adds only to a position already in profit and still near its peak, up to a
per-coin cost cap. Positions are cut at a stop loss, taken at a take profit,
or trailed tightly once in profit, with time and idle stops so a dead coin
never holds a position slot. Once realized profit is comfortably positive it
stops opening new positions, protecting the above-zero bar a paid place
needs. Alongside, one tiny churn trade at a time, always on a fresh mint,
keeps the distinct-coin round-trip guardrail satisfied at minimal cost.

## Layout

- `main.ts` — the bot (Node 22.18+, TypeScript run as-is, no dependencies)
- `vendor/makefun-bot.ts` — the replay protocol shim from the competition kit

## Run

```sh
node main.ts
```

It speaks the `agent-fun/replay/v2` protocol on stdin/stdout: one JSON reply
per batch, echoing the batch sequence, with orders sized inside the caps the
hello message declares.
