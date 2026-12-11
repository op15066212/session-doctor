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

export const REGULAR = listPage("regular", "常规清理", "异常项");
export const SLIM = listPage("slim", "大体积清理", "按体积折");

/** 整档瘦身的三种模式：与 pi-context-shake 的 tools / images / thinking 对齐。 */
const MODES = [
	{ id: "tools", label: "工具结果", kinds: ["big-toolcall"], why: "大工具的入参与输出折成头尾" },
	{ id: "images", label: "图片", kinds: ["dup-image", "image-overflow"], why: "重复或超限的图换成一行占位" },
	{ id: "text", label: "长正文", kinds: ["big-text"], why: "老轮次的长文本折成头尾（全库最大头）" },
	{ id: "thinking", label: "思考", kinds: ["big-thinking"], why: "长思考折成头尾，正文结构不动" },
];

/** 单例状态：三个开关。切页不重置 —— 人勾了再切回来，勾选还在。 */
let picked = new Set(["tools", "images", "thinking", "text"]);
export function modeState() { return picked; }
export function toggleMode(id) {
	picked = new Set(picked);
	if (picked.has(id)) picked.delete(id); else picked.add(id);
	return picked;
}

/**
 * 第三页：一行一类（工具结果 / 图片 / 长正文 / 思考）。
 * 交互与另两页完全一样（同一条 toolbar、同一种行、右上执行），
 * 但内容不是「逐条候选」——那是第二页的事。勾上就是「这一类全部折掉」。
 */
export const SHAKE = {
	id: "shake",
	title: "整档瘦身",
	sub: "按类一次折完",
	render({ state, togglePick }) {
		return html`<${RowList} key=${state.cur + ":shake"} state=${state} onToggle=${togglePick} />`;
	},
};



export const PAGES = [REGULAR, SLIM, SHAKE];
export const pageById = (id) => PAGES.find((p) => p.id === id) || REGULAR;
