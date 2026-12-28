// Test-only preload (`node --import`): the process's clock starts at TEST_NOW (epoch ms), so a test
// can stand a hook on either side of midnight.
const startsAt = Number(process.env.TEST_NOW);
if (Number.isFinite(startsAt)) {
	const real = Date.now;
	const shift = startsAt - real();
	Date.now = () => real() + shift;
}
