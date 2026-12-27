import assert from "node:assert/strict";
import { splitSize } from "./session-doctor/splitSize.js";

for (const [axis, fraction] of [["v", 0.5], ["h", 0.45]]) {
	for (const extent of [128, 480, 801, 1440, 2560]) {
		for (const asked of [-10, 40, 310, 1000, 10000]) {
			const normalized = splitSize(axis, asked, extent);
			assert.ok(normalized >= 0 && normalized <= extent * fraction);
			assert.equal(splitSize(axis, normalized, extent), normalized);
		}
	}
}
assert.equal(splitSize("h", 576, 800), 360);
assert.equal(splitSize("v", NaN, 900), undefined);
console.log("split-size: 50 drag/restore boundaries plus oversize and NaN passed");
