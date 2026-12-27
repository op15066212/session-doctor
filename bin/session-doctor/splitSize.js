// The same size must survive a drag/save/reopen cycle on the same viewport.
export function splitSize(axis, requested, extent) {
	if (!Number.isFinite(requested) || !Number.isFinite(extent) || extent <= 0) return undefined;
	const vertical = axis === "v";
	const max = Math.floor(Math.min(vertical ? 720 : Infinity, extent * (vertical ? 0.5 : 0.45)));
	const min = Math.min(vertical ? 220 : 60, max);
	return Math.min(max, Math.max(min, Math.round(requested)));
}

export function setSplit(axis, requested, persist = true) {
	const vertical = axis === "v";
	const key = vertical ? "sd.sideW" : "sd.logH";
	const css = vertical ? "--side-w" : "--log-h";
	const style = document.documentElement.style;
	if (requested === null) {
		style.removeProperty(css);
		if (persist) try { localStorage.removeItem(key); } catch { /* optional storage */ }
		return;
	}
	const size = splitSize(axis, requested, vertical ? window.innerWidth : window.innerHeight);
	if (size === undefined) return;
	style.setProperty(css, size + "px");
	if (persist) try { localStorage.setItem(key, String(size)); } catch { /* optional storage */ }
}

export function restoreSplits() {
	for (const [axis, key] of [["v", "sd.sideW"], ["h", "sd.logH"]]) {
		try {
			const value = Number(localStorage.getItem(key));
			if (Number.isFinite(value) && value > 0) setSplit(axis, value, false);
		} catch { /* privacy mode: keep CSS defaults */ }
	}
}
