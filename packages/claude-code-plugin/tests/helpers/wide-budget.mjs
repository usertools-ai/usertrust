// A test preload, with `--import`: the hook runs with UT_CC_TEST_BUDGET_MS of budget instead of
// its 10 s (the way SessionEnd's own budget is widened by CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS).
// A hook's budget is shares of it, so every limit inside the hook scales with it.
import { useHookBudget } from "../../hooks/lib.mjs";

const ms = Number(process.env.UT_CC_TEST_BUDGET_MS);
if (Number.isFinite(ms) && ms > 0) useHookBudget(ms);
