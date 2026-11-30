// Surge Rider: deterministic paper-trading bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2). The grader runs `node main.ts`; the strategy lives in
// strategy.ts and the SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for
// byte under vendor/ (it is not counted toward authorship).
//
// The bot trades 10 SOL of paper money on a replay of Solana memecoin data. It buys a
// young coin whose price climbs on broad buy flow and exits fast — take-profit,
// trailing stop, hard stop, flow fade, whale sell, or a time cap. Fully deterministic:
// no clock, no randomness, no network; two runs on the same replay produce identical
// action logs.

import { runBot } from './vendor/makefun-bot.ts';
import { surgeBot } from './strategy.ts';

await runBot(surgeBot());
