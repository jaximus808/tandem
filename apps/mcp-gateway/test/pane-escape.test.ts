/**
 * Escape as Node really reports it. `readline.emitKeypressEvents` gives a lone
 * ESC byte as `{ name: "escape", meta: true }`. The other pane tests send
 * `{ name: "escape" }`, which is why they passed while the key did nothing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import readline from "node:readline";
import { PassThrough } from "node:stream";

import { keyName, type PaneKey } from "../src/pane/keys.js";

/** The keypress Node emits for these bytes, read through its own parser. */
function escapeKeyFromNode(bytes: string): Promise<PaneKey> {
  return new Promise((resolve) => {
    const stream = new PassThrough();
    readline.emitKeypressEvents(stream);
    stream.once("keypress", (_s: string | undefined, key: PaneKey) => resolve(key));
    stream.write(bytes);
  });
}

test("a lone Escape from Node's keypress parser is named escape", async () => {
  const key = await escapeKeyFromNode("\x1b");
  assert.equal(key.name, "escape");
  assert.equal(keyName(key), "escape");
});

test("escape without the meta flag, and other meta keys, keep their names", () => {
  assert.equal(keyName({ name: "escape" }), "escape");
  assert.equal(keyName({ name: "escape", meta: true }), "escape");
  assert.equal(keyName({ name: "b", meta: true }), "meta-b");
  assert.equal(keyName({ name: "c", ctrl: true }), "ctrl-c");
});
