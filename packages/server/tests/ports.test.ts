// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { connect, createServer } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { holdPort, listeningPort, refusedPort, releaseHeldPorts } from "./helpers/ports.js";

afterEach(releaseHeldPorts);

function bind(port: number): Promise<"bound" | string> {
	return new Promise((resolve) => {
		const server = createServer();
		server.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"));
		server.listen(port, "127.0.0.1", () => server.close(() => resolve("bound")));
	});
}

describe("the ports a test hands to a server process", () => {
	it("a held port cannot be taken by another listener, and is free again once released", async () => {
		const held = await holdPort();
		// the steal: another listener tries the number while the test holds it
		expect(await bind(held.port)).toBe("EADDRINUSE");
		await held.release();
		expect(await bind(held.port)).toBe("bound");
	});

	it("a held port counts what reaches it", async () => {
		const held = await holdPort();
		expect(held.connections()).toBe(0);
		// the held listener counts, then hangs up: the client's close comes after the count
		await new Promise<void>((resolve) => {
			const socket = connect(held.port, "127.0.0.1");
			socket.once("close", () => resolve());
			socket.once("error", () => {});
		});
		expect(held.connections()).toBe(1);
	});

	it("a refused port refuses, and is not one the kernel gives out for port 0", async () => {
		const port = await refusedPort();
		const probe = createServer();
		await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
		const address = probe.address();
		await new Promise<void>((resolve) => probe.close(() => resolve()));
		if (address === null || typeof address === "string") throw new Error("no port");
		expect(port).toBeLessThan(address.port);
		expect(port).toBeLessThan(1024);
	});

	it("the port a server printed is read from its listening line, and only once the line is whole", () => {
		expect(listeningPort("")).toBeUndefined();
		expect(listeningPort("usertrust-server listening on 127.0.0.1:43")).toBeUndefined();
		expect(listeningPort("usertrust-server listening on 127.0.0.1:43127\n")).toBe(43127);
		expect(listeningPort("noise\nusertrust-server listening on 127.0.0.1:80\nmore\n")).toBe(80);
	});
});
