// Test-only preload: holds the process for 400 ms before anything else runs, as a busy host can delay a node start.
// Blocks the thread on purpose (no timer is involved), so nothing in the hook runs until it ends.
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
