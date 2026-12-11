/**
 * 三个页面，各自是一个单例：
 *   - 状态（勾了哪些模式）留在模块内，切页不重建；
 *   - 渲染只接收注入的 ctx，不 import app.js，避免环；
 *   - 加一个页面 = 加一个对象 + 在 PAGES 里排一行，壳不动。
 */
import { h } from "./vendor/preact.mjs";
import htm from "./vendor/htm.mjs";
import { RowList } from "./components.js";
import { fmtMB } from "./format.js";

const html = htm.bind(h);

/** 常规清理与大体积清理共用同一套列表：数据源由 store 的 page 决定，这里不重复实现。 */
const listPage = (id, title, sub) => ({
	id, title, sub,
	render({ state, togglePick }) {
		return html`<${RowList} key=${id + ":" + state.cur} state=${state} onToggle=${togglePick} />`;
	},
});

/** 2026-12-11 用户要求：三页合并成一页、一套逻辑。
 * 页面本身只剩「会话列表 + 一张清单」；异常与瘦身候选在 store 里合并去重，
 * 界面上不再分「常规清理 / 大体积清理 / 整档瘦身」三种口径。
 */
/** 折叠四类（保留给 doShake 的兼容出口；界面上已不分页，四类都并在同一张清单里）。 */
const MODES = [
	{ id: "tools", label: "工具结果", kinds: ["big-toolcall"] },
	{ id: "images", label: "图片", kinds: ["dup-image", "image-overflow"] },
	{ id: "text", label: "长正文", kinds: ["big-text"] },
	{ id: "thinking", label: "思考", kinds: ["big-thinking"] },
];

let picked = new Set(["tools", "images", "thinking", "text"]);
export function modeState() { return picked; }
export function toggleMode(id) {
	picked = new Set(picked);
	if (picked.has(id)) picked.delete(id); else picked.add(id);
	return picked;
}

export const ONE = listPage("all", "会话清理", "异常 + 瘦身");

export const REGULAR = ONE;
export const SLIM = ONE;
export const SHAKE = { ...ONE, kindsOf: (modes) => { const out = []; for (const m of MODES) if (modes.has(m.id)) out.push(...m.kinds); return [...new Set(out)]; } };

export const PAGES = [ONE];
export const pageById = () => ONE;
