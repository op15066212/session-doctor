/**
 * 异常类型表 —— 唯一源。store（统计与勾选）与 components（清单与卡片）都从这里取。
 *
 * 为什么必须抽出来（2026-11-25 端到端抓到的真 bug）：后端返回的 anomaly 只有 { kind, entry, block, bytes, why }，
 * **没有 action 字段**。而 store 里统计与「勾选全部可删」读的是 a.action ——
 * 于是可删数恒 0、按钮点了没反应。两处各自维护一份 kind→action 映射一定会这样分叉。
 *
 * action 语义：
 *   remove  整条删除
 *   strip   只摘掉命中的块（条目留下）
 *   fold    块内折叠
 *   relink  接回父指针（不删字节）
 *   clean   只删一个字段（块留下）
 *   info    只报告，不参与执行
 */
export const KINDS = {
	"zero-token":          { label: "空壳",     action: "remove", tone: "rem",  why: "空 content 且 0 token：失败的模型调用留下的空壳" },
	"dup-system":          { label: "重复快照", action: "remove", tone: "rem",  why: "与后面某条 system 快照内容完全相同（只保留最后一份）" },
	"dangling-edit":       { label: "悬空编辑", action: "remove", tone: "rem",  why: "targetId 已不存在，replacement 为 null" },
	'dead-call-only': { label: '孤立调用', action: 'remove', tone: 'rem', why: '只含没有结果的工具调用，没有对话正文' },
	"whitespace-only":     { label: "空白正文", action: "info", tone: "info", why: "正文属于用户或 AI 内容，不允许删除；需要修复请人工检查" },
	"unresolved-toolcall": { label: "死调用",   action: "strip",  tone: "fold", why: "工具调用没有对应的结果（中断留下的死引用）" },
	// 链上图片超过单次请求上限（上游原文写 20 张）：每轮请求都 400，会话永久卡死。
	// 会话本身看起来一切正常，只是再也发不出话 —— 所以它必须单独一类、单独可见。
	"image-overflow":      { label: "图片超限", action: "fold",   tone: "fold", why: "链上图片超过单次请求上限：每轮请求都会 400，折成占位才发得出去" },
	"dup-image":           { label: "重复图",   action: "fold",   tone: "fold", why: "同一张图在这一会话里重复出现" },
"stale-image":        { label: "移除旧图",     action: "image",  tone: "rem", why: "老轮次的图片：摘掉它才腾得出上游的图片张数配额（上限 20 张）" },
	"stale-custom": { label: "旧状态", action: "remove", tone: "rem", why: "保留每类最近 3 条快照、恢复起点和受保护消息需要的连接点" },
	'old-summary': { label: '旧摘要', action: 'fold', tone: 'fold', why: '所有分支均已有更新摘要，只缩短旧摘要' },
	"big-toolcall":        { label: "长参数",   action: "fold",   tone: "fold", why: "老轮次的超长工具参数" },
	"broken-link":         { label: "断链",     action: "relink", tone: "rel",  why: "父指针指向的条目不在文件里：接回时间上紧邻的前一条，一个字节不删" },
	"broken-compaction":   { label: "压缩起点断链", action: "relink", tone: "rel",  why: "firstKeptEntryId 不在 compaction 父链；仅有可验证候选时修复，否则逐项报告失败原因" },
	"repairable-compaction": { label: "压缩起点可修", action: "relink", tone: "rel", why: "旧版 firstKeptEntryIndex 唯一指向父链条目，可安全恢复保留起点" },
	"thinking-signature":  { label: "思考签名", action: "clean",  tone: "clean", why: "思考块的 API 签名（openai-completions 忽略；anthropic 必需，别清错协议）" },
	"bad-line":            { label: "坏行",     action: "info",   tone: "info", why: "这一行不是合法 JSON" },
	'context-edit-stale': { label: '旧空标记', action: 'remove', tone: 'rem', why: '只移除被覆盖的空标记，所有带内容的改写保留' },
};

/** 动作分组：给「全部可删 / 可折 / 可接 / 可清」四个复选框用。 */
/** 为什么动作分组也要在这张表里：界面与统计都从 metaOf 取，动作集合若另写一份，
 *  两处必然分叉 —— 2026-11-26 实测：fold 组的定义写成 ["fold"] 漏了 strip，
 *  于是「全部可折」点下去漏掉死调用那一类，而屏幕上没有任何东西指出这一点。 */
export const ACTIONS = {
	remove: { label: "全部可删", tone: "rem",   acts: ["remove"],            title: "删除类：整条 entry 去掉" },
	fold: { label: "全部可折", tone: "fold", acts: ["fold"], title: "缩短长内容，重复或超限图片替换为占位图" },
	image: { label: "移除图片", tone: "rem", acts: ["image"], title: "移除范围内的原图，即使只有一张。恢复需用备份。" },
	strip: { label: "移除无结果调用", tone: "rem", acts: ["strip"], title: "只移除没有结果的调用块" },
	relink: { label: "全部可接", tone: "rel", acts: ["relink"], title: "修复父指针或有可靠依据的压缩起点" },
	clean:  { label: "全部可清", tone: "clean", acts: ["clean"],             title: "清字段：只删 thinkingSignature，思考正文不动" },
};

/** 未知 kind 一律当 info：宁可少删，也不要按猜测去动数据。 */
export function metaOf(kind) {
	return Object.hasOwn(KINDS, kind) ? KINDS[kind] : { label: String(kind), action: "info", tone: "info", why: "" };
}

export const actionOf = (kind) => metaOf(kind).action;


// relink 只有扫描给出可信候选时才可执行；kind 本身不足以证明可修。
export function canExecute(a) {
	const meta = metaOf(a?.kind);
	return meta.action !== "info" && (a?.kind !== "broken-compaction" || (typeof a.repairCandidateId === "string" && a.repairCandidateId.trim().length > 0));
}
