// A test preload, with `--import`: the hook runs with UT_CC_TEST_BUDGET_MS of budget instead of
// its 10 s. Not SessionEnd: session-end.mjs sets its own budget (lib.mjs `sessionEndBudgetMs`,
// from CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS) when it loads, after this preload, and replaces it.
// A hook's budget is shares of it, so every limit inside the hook scales with it.
import { useHookBudget } from "../../hooks/lib.mjs";

const ms = Number(process.env.UT_CC_TEST_BUDGET_MS);
if (Number.isFinite(ms) && ms > 0) useHookBudget(ms);
