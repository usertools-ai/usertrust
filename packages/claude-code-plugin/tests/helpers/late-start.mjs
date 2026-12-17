// A test preload, with `--import`: the hook's clock (Date.now) moves on by UT_CC_TEST_LATE_START_MS
// when its input has been read (stdin's `end`), as if the hook had begun that long before it
// got its input: a hook started late, as on a loaded machine, with no real wait and no load. Its
// budget counts from its start (launch.mjs), which is before its input is read, so the hook
// then has that much less of it left.
const late = Number(process.env.UT_CC_TEST_LATE_START_MS);
if (Number.isFinite(late) && late > 0) {
	const realNow = Date.now.bind(Date);
	let moved = 0;
	Date.now = () => realNow() + moved;
	const on = process.stdin.on.bind(process.stdin);
	process.stdin.on = (event, listener) =>
		on(
			event,
			event === "end"
				? (...args) => {
						moved = late;
						return listener(...args);
					}
				: listener,
		);
}
