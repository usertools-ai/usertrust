// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { EventEmitter } from "node:events";
import { connect, createServer, type Socket } from "node:net";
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
	it("a held port cannot be taken by another listener", async () => {
		const held = await holdPort();
		// the steal: another listener tries the number while the test holds it
		expect(await bind(held.port)).toBe("EADDRINUSE");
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
		await new Promise<void>((resolve, reject) => {
			probe.once("error", reject);
			probe.listen(0, "127.0.0.1", resolve);
		});
		const address = probe.address();
		await new Promise<void>((resolve) => probe.close(() => resolve()));
		if (address === null || typeof address === "string") throw new Error("no port");
		expect(port).toBeLessThan(address.port);
		expect(port).toBeLessThan(1024);
	});

	it("a port is refused only by ECONNREFUSED: an answer or any other error fails by name", async () => {
		// a socket that ends the way the test says, on the next tick
		const dialing =
			(ending: "connect" | NodeJS.ErrnoException) => (): Pick<Socket, "once" | "destroy"> => {
				const socket = new EventEmitter() as unknown as Pick<Socket, "once" | "destroy">;
				(socket as { destroy: () => void }).destroy = () => {};
				queueMicrotask(() =>
					(socket as unknown as EventEmitter).emit(
						ending === "connect" ? "connect" : "error",
						ending === "connect" ? undefined : ending,
					),
				);
				return socket;
			};
		const ending = (code: string): NodeJS.ErrnoException =>
			Object.assign(new Error(code), { code });
		expect(await refusedPort(dialing(ending("ECONNREFUSED")))).toBe(1);
		await expect(refusedPort(dialing("connect"))).rejects.toThrow(
			/ended answered, not ECONNREFUSED/,
		);
		// a sandbox that forbids the socket, a missing route, a timeout: none of them is a refusal
		for (const code of ["EPERM", "ENETUNREACH", "ETIMEDOUT"]) {
			await expect(refusedPort(dialing(ending(code)))).rejects.toThrow(
				new RegExp(`ended ${code}, not ECONNREFUSED`),
			);
		}
	});

	it("the port a server printed is read from its listening line, and only once the line is whole", () => {
		expect(listeningPort("")).toBeUndefined();
		expect(listeningPort("usertrust-server listening on 127.0.0.1:43")).toBeUndefined();
		expect(listeningPort("usertrust-server listening on 127.0.0.1:43127\n")).toBe(43127);
		expect(listeningPort("noise\nusertrust-server listening on 127.0.0.1:80\nmore\n")).toBe(80);
	});
});
