// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { Boot } from "./boot/boot.js";
import { DeskShell } from "./desk/desk-shell.js";
import { DeskProvider } from "./desk/desk-state.js";

/**
 * The page is the desk: its state, then its shell. Everything the page draws lives under `desk/` and `windows/`; the
 * vault boot (`boot/`) lies over it while it runs, once per session.
 */
export function App(): React.JSX.Element {
	return (
		<>
			<DeskProvider>
				<DeskShell />
			</DeskProvider>
			<Boot />
		</>
	);
}
