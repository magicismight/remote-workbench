import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import guard from "./guard.cjs";

export function macPeer(owner, clock = () => performance.now()) {
  let lastPulse = -Infinity;
  return {
    acknowledge(id) {
      assert.equal(id, owner, "Unexpected Linux workspace binding");
      lastPulse = clock();
      return { owner };
    },
    requireOnline() {
      if (clock() - lastPulse >= guard.expiry) throw Error("Bound Linux workspace is offline");
    },
  };
}
