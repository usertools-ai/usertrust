import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
export default defineConfig({
	resolve: {
		alias: {
			// Resolve workspace packages to source for tests (dist/ may not exist in CI)
			// before `usertrust`: an alias matches by prefix, so the entry for the bare name would take this one
			"usertrust/receipt": resolve(__dirname, "packages/core/src/receipt/format.ts"),
			usertrust: resolve(__dirname, "packages/core/src/index.ts"),
			"usertrust/headless": resolve(__dirname, "packages/core/src/headless.ts"),
			"usertrust-verify": resolve(__dirname, "packages/verify/src/index.ts"),
		},
	},
	test: {
		globals: false,
		include: ["packages/*/tests/**/*.test.ts"],
		// A filter that matches no test file must FAIL, not pass: a typo in a CI
		// step, a script or a lane's command (a path written relative to a package
		// directory, say) would otherwise print "No test files found" and exit 0,
		// which every exit-code reader takes for green. Pinned by
		// packages/core/tests/harden/vitest-no-tests-fails.test.ts.
		passWithNoTests: false,
		// Before each test file: none of the claude-code-plugin's variables (UT_CC_CONFIG and every
		// setting) survives from the host, so no test reads or writes a live plugin state dir.
		setupFiles: [
			"packages/claude-code-plugin/tests/helpers/isolate-env.ts",
			// A temporary HOME for every test file: no test writes into the real ~/.usertrust.
			"packages/core/tests/helpers/isolate-home.ts",
		],
		coverage: {
			provider: "v8",
			include: ["packages/*/src/**/*.ts"],
			// CLI entrypoints are process-level scripts (parse argv, print,
			// process.exit) — excluded from unit coverage. verify's CLI is a
			// single file rather than a cli/ directory.
			exclude: [
				"packages/*/src/cli/**",
				"packages/verify/src/cli.ts",
				"packages/ui/src/app/**",
				// Bin entry — argv parsing + browser open; runtime-smoke-tested, not unit-testable
				"packages/ui/src/server/main.ts",
			],
			// Enforced in the same `vitest run --coverage` that runs the tests: vitest exits non-zero when a metric is
			// below its threshold (coverage.thresholds, https://vitest.dev/config/coverage#coverage-thresholds), so
			// CI needs no second run of the suite to check them.
			thresholds: {
				lines: 92,
				branches: 84,
				functions: 90,
				statements: 92,
			},
		},
	},
});
