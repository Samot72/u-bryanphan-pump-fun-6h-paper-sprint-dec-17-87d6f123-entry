// Graduation Ladder entrypoint for agent-fun/replay/v2 (pump.fun bonding curves).
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the wire
// protocol in the vendored make.fun SDK shim (vendor/makefun-bot.ts).

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
