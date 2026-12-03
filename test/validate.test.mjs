/**
 * `maxProperties` and `additionalProperties`, added for the monitor `metadata`
 * object: up to 8 keys, each value a string of at most 512 characters.
 */
import test from "node:test";
import assert from "node:assert/strict";

const { validateArgs, unsupportedKeywords } = await import("../dist/validate.js");

const schema = {
  type: "object",
  properties: {
    metadata: { type: "object", maxProperties: 2, additionalProperties: { type: "string", maxLength: 3 } },
  },
};

test("an object within maxProperties whose values match additionalProperties passes", () => {
  assert.equal(validateArgs(schema, { metadata: { a: "x", b: "y" } }), null);
});

test("an object with more keys than maxProperties is refused", () => {
  assert.match(validateArgs(schema, { metadata: { a: "x", b: "y", c: "z" } }), /at most 2/);
});

test("a value of the wrong type is refused with its path", () => {
  assert.match(validateArgs(schema, { metadata: { a: 1 } }), /Expected string for `metadata\.a`/);
});

test("a value breaking a constraint of additionalProperties is refused", () => {
  assert.match(validateArgs(schema, { metadata: { a: "long" } }), /at most 3 characters/);
});

test("unsupportedKeywords looks inside additionalProperties", () => {
  assert.deepEqual(unsupportedKeywords({ type: "object", additionalProperties: { type: "string", pattern: "x" } }), ["pattern"]);
});
