// A SubagentStop that starts late defers the call it had not claimed, the session-wide Stop charges it once, and SessionEnd finds it charged: see helpers/awaiting-orders.ts (THE BUDGET).
import { defineAwaitingOrders } from "./helpers/awaiting-orders.js";

defineAwaitingOrders("fork", 3, "one", { starved: true });
