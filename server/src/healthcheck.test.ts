import assert from "node:assert/strict";
import { test } from "node:test";
import { healthUrl } from "./healthcheck.ts";

test("healthUrl maps listen addresses to reachable targets", () => {
  assert.equal(healthUrl({}), "http://127.0.0.1:3402/health");
  assert.equal(healthUrl({ HOST: "0.0.0.0", PORT: "3402" }), "http://127.0.0.1:3402/health");
  assert.equal(healthUrl({ HOST: "::" }), "http://[::1]:3402/health");
  assert.equal(healthUrl({ HOST: "fd00::5", PORT: "8080" }), "http://[fd00::5]:8080/health");
  assert.equal(healthUrl({ HOST: "10.128.0.2" }), "http://10.128.0.2:3402/health");
});
