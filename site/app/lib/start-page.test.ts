/** The start page of verify.usertrust.ai sends visitors to usertrust.ai; nothing else on that host is sent anywhere. */
import assert from "node:assert/strict";
import test from "node:test";
import nextConfig from "../../next.config";

test("only the start page, only on verify.usertrust.ai, and not for good", async () => {
	const all = (await nextConfig.redirects?.()) ?? [];
	assert.deepEqual(
		all.filter((r) => r.has || r.destination.startsWith("https://usertrust.ai")),
		[
			{
				source: "/",
				has: [{ type: "host", value: "verify.usertrust.ai" }],
				destination: "https://usertrust.ai/",
				permanent: false,
			},
		],
	);
	assert.deepEqual(all.map((r) => r.source).sort(), ["/", "/github"]);
});
