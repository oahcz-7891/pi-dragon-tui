/**
 * Editor Border Color — 把输入框的上下两条边框线固定成一个颜色，
 * 并让 working 指示器（spinner + "Working" 文案）使用同一个颜色。
 *
 * 装了它会覆盖主题的 thinkingOff~thinkingMax / bashMode 边框色；
 * 删掉文件并重启后恢复主题默认行为。
 *
 * 原理：
 * interactive-mode 在“切换思考等级 / 进入 bash 模式 / 换主题”时都会执行
 *     this.editor.borderColor = theme.getThinkingBorderColor(level);
 * 所以只在构造函数里赋值会被覆盖。这里用 getter/setter 把实例上的
 * borderColor 锁定：getter 永远返回我们的着色函数，setter 忽略外部写入。
 *
 * working 颜色：
 * 开启 embedWorkingStatus 后，pi 会走
 *     colorFn = (text) => editor.borderColor(text)
 * 交给 WorkingStatusIndicator 同时给 spinner 和文案上色，
 * 因此 working 自动和边框同色。
 *
 * 输入框边框：
 * 默认（"line"）保持 pi 原生观感：只画上下两条横线，没有左右竖线。
 * 设 FRAME_STYLE_DEFAULT = "rounded" 时在子类里把宽度减 2 交给基类渲染，
 * 再补上 │ 与 ╭╮╰╯，得到完整圆角盒子。
 * 也可以随时在 /dragon 菜单里（Frame style）切，写配置、重启仍生效。
 *
 * 输入框提示符：
 * 第一行行首画 `>` 或 `_`（默认隐藏），续行缩进按它的宽度自动对齐。
 * 在 /dragon 菜单里（Prompt glyph）切 / 关掉，同样写配置、重启仍生效。
 *
 * 安装方式（二选一）：
 *   1. package 方式：pi install /绝对路径/pi-dragon-tui（或 pi install git:github.com/xxx/pi-dragon-tui）
 *   2. 手拷方式：把本目录下的 index.ts / palette.ts / picker.ts / rounded-frame.ts
 *      一起放进 ~/.pi/agent/extensions/
 * 生效方式：重启 pi（首次新增文件），之后改动可用 /reload
 */

import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionContext,
	type KeybindingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	foregroundAnsi,
	mixColors,
	parseColor,
	sliceByColumn,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type {
	Component,
	EditorTheme,
	TUI,
	TuiMouseEvent,
	TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { installRoundedCustom, type RoundedDialogsConfig } from "./rounded-frame.ts";
import { DragonMenu } from "./picker.ts";
import {
	FRAME_STYLE_LABELS,
	PALETTES,
	PROMPT_GLYPH_LABELS,
	readSavedFrameStyle,
	readSavedHex,
	readSavedPromptGlyph,
	readSavedThinkingMode,
	readSavedTps,
	saveFrameStyle,
	saveHex,
	savePromptGlyph,
	saveThinkingMode,
	saveTps,
	TPS_MODE_LABELS,
	type FrameStyle,
	type PromptGlyph,
	type ThinkingMode,
	type TpsMode,
} from "./palette.ts";

// ─────────────────────────────── 配置 ───────────────────────────────

/**
 * 默认边框颜色，6 位 hex。默认 = 贝吉塔蓝 #7d9ed4。
 *
 * 只是默认值：`/dragon` 菜单保存过选择时会被它覆盖（见 palette.ts）。
 */
const BORDER_HEX = "#7d9ed4";

/**
 * working 指示器（spinner + "Working" 文案）的颜色，6 位 hex。
 * 留成 undefined 就跟随 BORDER_HEX（即默认的与边框同色）。
 */
const WORKING_HEX: string | undefined = undefined;

/** 想再细分时用：单独指定 spinner 与文案的颜色，优先级高于 WORKING_HEX。 */
const WORKING_SPINNER_HEX: string | undefined = undefined;
const WORKING_TEXT_HEX: string | undefined = undefined;

/**
 * working 指示器显示的固定文案（spinner 右侧那行字），如 "Working"。
 * 留成 undefined 就保持 pi 默认文案。
 * 只要 WORKING_WORDS 非空，就以随机词为准，这个会被忽略。
 */
const WORKING_TEXT: string | undefined = undefined;

/**
 * 娜美克星语风随机词。非空时每轮开始随机取一个，
 * 并按 WORKING_ROTATE_MS 在 streaming 期间持续轮换。想加词直接往数组里塞。
 *
 * 音系参考动画里那套：双辅音（kk / pp / tt / rr）、
 * -nga / -puru / -tto / -paro 结尾、a/i/u/o/e 元音为主。
 * Takkaraputo / Popurunga / Pupirittoparo 是原作召唤神龙的咒语，
 * Purunga 是神龙之名，Yunzabit 一般被当成「龙珠」的娜美克语（存疑）。
 */
const WORKING_WORDS: string[] = [
	"Takkaraputo",
	"Popurunga",
	"Pupirittoparo",
	"Rittoparo",
	"Purunga",
	"Yunzabit",
];

/** 轮换间隔（毫秒）。0 = 每轮只随机一次，中途不再变。 */
const WORKING_ROTATE_MS = 4000;

/** 随机文案后面要不要加省略号，跟 Claude 一样那种。 */
const WORKING_SUFFIX = "…";

/**
 * 底部状态栏的生成速度统计（TPS，tokens/s）。
 *
 * 口径：用 usage.output（已含 reasoning / thinking token）。
 * 从第一个 token 到达才开始计时，所以不含首字延迟（TTFT），也不含等工具 / 等网络的时间。
 * 生成过程中显示当条消息的实时速度；一旦停下（一条消息结束 / 整轮结束）就换成
 * 整个会话的平均值（累计 tokens ÷ 累计生成时间）。数值整段会话都不消失，
 * 只有 session_start（新会话 / 切会话）才清空。不想要就设 TPS_ENABLED = false。
 *
 * 显示成一行主题色文字（用边框那套配色 border.paint，跟 /dragon 换色联动）：
 *   "status"  `48.2 tok/s` —— 走 ctx.ui.setStatus()，占状态栏扩展状态那一行；
 *   "corner"  `48.2 tps`   —— 画在输入框顶边框右上角，状态栏不占行。
 *   "off"     整项隐藏。
 * 不会改动原生 footer。
 *
 * 显示方式由 /dragon 菜单里的 TPS 项控制（默认 corner，见 TPS_DEFAULT）。
 */
const TPS_ENABLED = true;
/**
 * TPS 默认显示方式。默认 "corner" = 画在输入框顶边框右上角，
 * 想要换就在 /dragon 菜单里切（off / status / corner，写配置、重启仍生效）。
 * TPS_ENABLED = false 时整项从菜单里消失，连统计都不做。
 */
const TPS_DEFAULT: TpsMode = "corner";
/** 数字前后的文案；现在是空串（不显示前缀）。 */
const TPS_PREFIX = "";
/** 底部状态栏的文案后缀（status 档）：紧贴数字，不加空格。 */
const TPS_SUFFIX = "tok/s";
/** 输入框顶边框右上角的文案后缀（corner 档）：数字和 tps 之间留一个空格。 */
const TPS_SUFFIX_CORNER = " tps";
/** 实时刷新节流（毫秒）：delta 来得太密，没必要每个 token 都重绘一次。 */
const TPS_REFRESH_MS = 250;
/**
 * 右上角 corner 档在 agent loop 期间的流光彩带（取自 pi /login 里 Radius 选项的
 * radiusShimmer）：四个 Radius logo 色，每 4 个字符一段，10 字符/秒自左向右流过。
 * 从 agent_start 一直流到 agent_end，停下后切回静态边框色。
 */
const RADIUS_COLORS = ["#4d9abf", "#83ccd2", "#f1be57", "#f09082"].map((hex) => parseColor(hex));
const RADIUS_CHARS_PER_COLOR = 4;
const RADIUS_CHARS_PER_SECOND = 10;
/** 流光重绘间隔（毫秒）。 */
const RADIUS_FRAME_MS = 50;
/** corner 档在 agent loop 期间是否启用 Radius 流光（false = 保持静态边框色）。 */
const TPS_SHIMMER_ENABLED = false;
/** 小于这个秒数不报数值，避开刚开头几毫秒的采样抖动。 */
const TPS_MIN_SECONDS = 0.25;
/** ctx.ui.setStatus 用的 key，同 key 覆盖、传 undefined 清空。 */
const TPS_KEY = "dragon-tps";

/**
 * 输入框（editor）与 ctx.ui.custom() 弹框的边框样式：
 *
 *   "rounded"   ╭──────────────╮
 *               │ > 输入内容    │
 *               ╰──────────────╯
 *
 *   "line"      ────────────────
 *                > 输入内容
 *               ────────────────
 *               只留上下两条横线，没有左右竖线（pi 原生观感）。
 *
 * 这里只是默认值：/dragon 菜单（Frame style）保存过选择时以存的为准；运行时切换即时生效，
 * 输入框与之后打开的弹框都会跟着变。
 */
const FRAME_STYLE_DEFAULT: FrameStyle = "line";

/**
 * 输入框行首提示符。`PROMPT_GLYPH_DEFAULT` 不是 "none" 时，第一行内容前画
 * `PROMPT_LEAD + glyph + 空格`；续行缩进按提示符的实际宽度自动生成，
 * 所以换行后上下两行文字始终对齐。
 *
 * 这里只是默认值：/dragon 菜单（Prompt glyph）保存过选择时以存的为准；
 * 运行时切换即时生效、写配置、重启仍生效。可选 "none" / ">" / "_"，
 * 想再加字形就改 palette.ts 的 PROMPT_GLYPHS。
 * 颜色跟随边框（BORDER_HEX / `/dragon`），不单独配。
 */
const PROMPT_LEAD = " ";
const PROMPT_GLYPH_DEFAULT: PromptGlyph = "none";

/** 当前提示符：模块加载时读配置，被 /dragon 菜单改。 */
let promptGlyph: PromptGlyph = readSavedPromptGlyph() ?? PROMPT_GLYPH_DEFAULT;

/** 实际要画的字形（"none" 就是空串），下面几处都读它。 */
function promptGlyphChar(): string {
	return promptGlyph === "none" ? "" : promptGlyph;
}

/** 提示符占的列数：前置空格 + 字形 + 尾随空格。隐藏时为 0。 */
function promptWidth(): number {
	const glyph = promptGlyphChar();
	return glyph ? visibleWidth(PROMPT_LEAD) + visibleWidth(glyph) + 1 : 0;
}

/**
 * 给所有扩展的 `ctx.ui.custom()` 弹框套边框（圆角 / 纯横线跟随 FRAME_STYLE_DEFAULT）。
 * 关掉就设 ROUNDED_ENABLED = false；只想给 overlay 浮层加就设 overlayOnly = true。
 * 注意：内置的 select / confirm / input / editor 不走 custom，不受影响。
 */
const ROUNDED_ENABLED = true;
const ROUNDED_CONFIG: RoundedDialogsConfig = {
	borderColor: "accent",
	paddingX: 1,
	paddingY: 0,
	overlayOnly: false,
	// pi 的弹窗组件常在顶部/底部各画一条 DynamicBorder（整行 ─），
	// 跟圆角框叠在一起就是"框里还有两条横线"。true = 砍掉它们，设 false 保留原生。
	// 顶部看第一行；底部会向尾部回扫几行，因为有的弹窗把快捷键提示放在底边框下面。
	stripInnerRules: true,
};

/**
 * 收起思考（ctrl+T 隐藏）时思考块怎么画 —— 三选一，由
 * `/dragon` 菜单里的 Collapsed thinking 这一项决定；改过就写进配置文件，存过以存的为准。
 *
 * 三个值里的“行”只数实时内容，不含 pi 原生那行 `Thinking...`：
 *
 *   "line1"   pi 原生标题 `Thinking...` + 1 行实时内容
 *   "line2"   pi 原生标题 `Thinking...` + 2 行实时内容
 *              流式中 = 最新 N 行（超宽保留尾部、前面加省略号，像个跑马灯）
 *              结束后 = 最后一行末尾追加展开提示（THINKING_HINT）
 *   "hidden"  只显示 pi 原生那行 `Thinking...`，不接任何实时内容
 *
 * 只影响折叠状态；展开（ctrl+T 摊开、或点单个块）时 pi 原生渲染完全不动。
 */
const THINKING_MODE_DEFAULT: ThinkingMode = "hidden";

/**
 * 思考结束后追加在实时行末尾的提示（前面会自动留一个空格）。
 * 想换文案改这里；留空字符串就只显示那一行、没有提示。
 * 终端太窄放不下时会自动省掉提示，优先保证正文那行。
 */
const THINKING_HINT = "… (ctrl+t 展开)";

// ─────────────────────────────── 着色 ───────────────────────────────

export type ColorMode = "truecolor" | "256color";
type ColorFn = (text: string) => string;

function hexToRgb(hex: string): [number, number, number] {
	const cleaned = hex.replace("#", "");
	if (cleaned.length !== 6) {
		throw new Error(`Invalid hex color: ${hex}`);
	}
	const r = parseInt(cleaned.slice(0, 2), 16);
	const g = parseInt(cleaned.slice(2, 4), 16);
	const b = parseInt(cleaned.slice(4, 6), 16);
	if ([r, g, b].some(Number.isNaN)) {
		throw new Error(`Invalid hex color: ${hex}`);
	}
	return [r, g, b];
}

/** 与 pi 主题一致的近似算法：在 6×6×6 色块与 24 级灰阶之间取更近的那个。 */
function rgbTo256(r: number, g: number, b: number): number {
	const q = [r, g, b].map((v) => Math.round((v / 255) * 5));
	const cubeIndex = 16 + 36 * q[0]! + 6 * q[1]! + q[2]!;
	const cubeValue = q.map((v) => v * 51);
	const grayIndex = Math.max(0, Math.min(23, Math.round(((r + g + b) / 3 - 8) / 10)));
	const grayValue = 8 + grayIndex * 10;
	const cubeDist =
		(cubeValue[0]! - r) ** 2 + (cubeValue[1]! - g) ** 2 + (cubeValue[2]! - b) ** 2;
	const grayDist = (grayValue - r) ** 2 + (grayValue - g) ** 2 + (grayValue - b) ** 2;
	return grayDist < cubeDist ? 232 + grayIndex : cubeIndex;
}

/** 生成前景色着色函数；按终端颜色能力自动选择 truecolor / 256 色。 */
function makeColorFn(hex: string, mode: ColorMode): ColorFn {
	const [r, g, b] = hexToRgb(hex);
	const ansi =
		mode === "truecolor" ? `\x1b[38;2;${r};${g};${b}m` : `\x1b[38;5;${rgbTo256(r, g, b)}m`;
	return (text: string) => `${ansi}${text}\x1b[39m`;
}

/**
 * 可变的边框着色器。
 *
 * editor 的 borderColor getter 与 rounded-frame 都持有同一个 `paint` 引用，
 * 换色时只替换内部函数，不重建任何组件 —— 所以 `/dragon` 一敲完就生效，
 * 输入框里的草稿也不会丢（也不需要 /reload）。
 */
class BorderColor {
	private hexValue: string;
	private mode: ColorMode;
	private fn: ColorFn;
	/** 稳定的引用，外部只拿它。 */
	readonly paint: ColorFn;

	constructor(hex: string, mode: ColorMode = "truecolor") {
		this.hexValue = hex;
		this.mode = mode;
		this.fn = makeColorFn(hex, mode);
		this.paint = (text: string) => this.fn(text);
	}

	get hex(): string {
		return this.hexValue;
	}

	setHex(hex: string): void {
		if (hex === this.hexValue) return;
		this.hexValue = hex;
		this.fn = makeColorFn(hex, this.mode);
	}

	/** 终端颜色能力要到 session_start 才知道，那时补一次。 */
	setMode(mode: ColorMode): void {
		if (mode === this.mode) return;
		this.mode = mode;
		this.fn = makeColorFn(this.hexValue, mode);
	}
}

// ───────────────────────────── TPS 统计 ─────────────────────────────

/** 只取用到的字段，避免依赖未导出的内部类型。 */
type AssistantMessageLike = {
	role?: string;
	usage?: { output?: number };
	content?: ReadonlyArray<{ type?: string; text?: string; thinking?: string }>;
};

/** 给 text 逐字符上 Radius 流光色；elapsedMs = 已经流动的毫秒数。 */
function radiusShimmer(text: string, elapsedMs: number, mode: ColorMode): string {
	const cycle = RADIUS_COLORS.length * RADIUS_CHARS_PER_COLOR;
	const offset = (elapsedMs / 1000) * RADIUS_CHARS_PER_SECOND;
	let result = "";
	let index = 0;
	for (const char of text) {
		const position = (((index - offset) % cycle) + cycle) % cycle;
		const band = Math.floor(position / RADIUS_CHARS_PER_COLOR);
		const t = position / RADIUS_CHARS_PER_COLOR - band;
		// Smoothstep 混色，跟 pi 的 radiusShimmer 一致。
		const amount = t * t * (3 - 2 * t);
		const from = RADIUS_COLORS[band]!;
		const to = RADIUS_COLORS[(band + 1) % RADIUS_COLORS.length]!;
		result += foregroundAnsi(mixColors(from, to, amount, "srgb"), mode) + char;
		index++;
	}
	return `${result}\x1b[39m`;
}

/** 生成速度保留一位小数；上到三位数（100+）就取整，省得数字乱跳。 */
function formatTps(value: number): string {
	if (!Number.isFinite(value) || value <= 0) return "0.0";
	return value >= 100 ? String(Math.round(value)) : value.toFixed(1);
}

/**
 * 一条 assistant 消息目前已产出的 token 数。
 * 优先用运行商上报的 usage.output；有的 provider 只在结束时才给，
 * 流式途中就按正文 + 思考的字符数粗估（÷4），让 TPS 能实时动起来。
 */
function countOutputTokens(message: AssistantMessageLike): number {
	const reported = message.usage?.output ?? 0;
	if (reported > 0) return reported;
	let chars = 0;
	for (const block of message.content ?? []) {
		if (block.type === "text") chars += block.text?.length ?? 0;
		else if (block.type === "thinking") chars += block.thinking?.length ?? 0;
	}
	return Math.round(chars / 4);
}

// ───────────────────────────── 编辑器 ─────────────────────────────

/** 只取用到的字段，避免依赖未导出的内部类型。 */
type WorkingIndicatorLike = {
	kind?: string;
	spinnerColorFn?: ColorFn;
	messageColorFn?: ColorFn;
	updateDisplay?: () => void;
};

class FixedBorderEditor extends CustomEditor {
	private readonly mode: ColorMode;
	/** 每次渲染都重新取一次，/dragon 菜单切完下一帧就生效。 */
	private readonly frameStyle: () => FrameStyle;
	/** 右上角 TPS 文字（未着色）；undefined = 不显示。每次渲染取一次。 */
	private readonly cornerTps: () => string | undefined;
	/** 右上角 TPS 的 Radius 流光：返回已流动毫秒数；undefined = 不流动，用边框色。 */
	private readonly cornerShimmer: () => number | undefined;

	constructor(
		tui: TUI,
		theme: EditorTheme,
		keybindings: KeybindingsManager,
		colorFn: ColorFn,
		mode: ColorMode,
		frameStyle: () => FrameStyle,
		cornerTps: () => string | undefined,
		cornerShimmer: () => number | undefined,
	) {
		// embedWorkingStatus: true → working 指示器渲染在顶边框内，
		// 并用 borderColor 给 spinner 与文案上色（即与边框同色）。
		super(tui, theme, keybindings, { embedWorkingStatus: true });
		this.mode = mode;
		this.frameStyle = frameStyle;
		this.cornerTps = cornerTps;
		this.cornerShimmer = cornerShimmer;

		// pi 会在思考等级 / bash 模式 / 主题变化时覆写 borderColor，
		// 用访问器把它锁死，外部赋值一律忽略。
		Object.defineProperty(this, "borderColor", {
			get: () => colorFn,
			set: () => {},
			configurable: true,
			enumerable: true,
		});
	}

	/**
	 * 输入框边框。基类只画上下两条横线（内容是内缩 padding 的整行）。
	 *
	 *   rounded  把宽度减 2 交给基类渲染，再给每一行左右补上 │，
	 *            顶/底两行补上 ╭╮ / ╰╯，得到一个完整的圆角盒子。
	 *   line     不补 │ / ╭╮╰╯，只把顶/底横线补满宽度，保持 pi 原生观感；
	 *            提示符缩进照旧。
	 *
	 * 行数不变（顶边仍是第 0 行），所以硬光标定位、内联渲染的
	 * 行数计算都不用改。
	 */
	override render(width: number): string[] {
		const safeWidth = Math.max(1, Math.floor(width));
		const pw = promptWidth();
		// 只有 rounded 才描左右 │；line 只影响顶/底横线。
		// 太窄画不下左右边框就退回基类；但这样内容仍会被缩窄，只是不补 │。
		const framed = this.frameStyle() === "rounded" && safeWidth >= 4 + pw;

		// 既不加提示符也不描边 → 完全保持基类行为；右上角 TPS 仍要叠上去。
		if (!framed && pw === 0) {
			return this.decorateTop(super.render(safeWidth), safeWidth, false);
		}

		// 提示符和左右 │ 都算在总宽里，交给基类的宽度要相应减少，
		// 否则文字换行宽度会比实际可用空间多几列。
		const inner = safeWidth - pw - (framed ? 2 : 0);
		if (inner < 1) {
			return super.render(safeWidth);
		}

		const lines = super.render(inner);
		if (lines.length === 0) {
			return lines;
		}

		// 提示符字形（"none" → 空串），第一行才画。
		const glyph = promptGlyphChar();

		// 基类 layout： [顶边框, ...可见内容行, 底边框, ...补全列表]
		// renderedVisibleLineCount 是私有字段，这里按结构取用。
		const visibleCount = (
			this as unknown as { renderedVisibleLineCount?: number }
		).renderedVisibleLineCount ?? Math.max(0, lines.length - 2);
		const bottomIndex = Math.min(1 + visibleCount, lines.length - 1);

		const corner = (ch: string) => this.borderColor(ch);
		const out: string[] = [];

		// 提示符占掉的列，用 ─ 补在横边框后面，保持框宽一致。
		// 必须一并着色，否则这几格会保持终端默认前景色（看着像「最右边颜色不对」）。
		const borderPad = pw > 0 ? this.borderColor("─".repeat(pw)) : "";
		const left = framed ? corner("│") : "";
		const right = framed ? corner("│") : "";

		out.push(
			framed
				? corner("╭") + lines[0]! + borderPad + corner("╮")
				: lines[0]! + borderPad,
		);

		for (let i = 1; i < bottomIndex; i++) {
			// 第一行画 ` > `，续行用同宽空格缩进，换行后文字左边对齐。
			const prefix = glyph
				? i === 1
					? PROMPT_LEAD + this.borderColor(glyph) + " "
					: " ".repeat(pw)
				: "";
			out.push(left + prefix + lines[i]! + right);
		}

		if (bottomIndex >= 1) {
			out.push(
				framed
					? corner("╰") + lines[bottomIndex]! + borderPad + corner("╯")
					: lines[bottomIndex]! + borderPad,
			);
		}

		// 补全列表留在盒子下方，但整体右移，跟输入文字对齐。
		const listIndent = " ".repeat(pw + (framed ? 1 : 0));
		for (let i = bottomIndex + 1; i < lines.length; i++) {
			out.push(listIndent + lines[i]!);
		}

		return this.decorateTop(out, safeWidth, framed);
	}

	/**
	 * 把 TPS 文字叠在顶边框右上角：切掉那一截横线换成文字，总宽不变。
	 * 不紧贴最右，文字后留两格横线：
	 *   圆角   `╭──── 48.2 tps ──╮`
	 *   无圆角 `──── 48.2 tps ──`
	 */
	private decorateTop(
		lines: string[],
		width: number,
		framed: boolean,
	): string[] {
		if (lines.length === 0) return lines;
		const text = this.cornerTps();
		if (!text) return lines;
		const labelWidth = visibleWidth(text);
		// 圆角：前缀 + " " + 文字 + " " + "──" + ╮；无圆角：前缀 + " " + 文字 + " " + "──"。
		const trail = framed ? ` ──╮` : " ──";
		const suffixWidth = labelWidth + visibleWidth(trail) + 1;
		// 太窄放不下就放弃，别把边框挤坏。
		if (width < suffixWidth + 6) return lines;
		const prefix = sliceByColumn(lines[0]!, 0, width - suffixWidth);
		const elapsed = this.cornerShimmer();
		const painted =
			elapsed === undefined ? this.paintTpsText(text) : radiusShimmer(text, elapsed, this.mode);
		lines[0] = prefix + this.borderColor(" ") + painted + this.borderColor(trail);
		return lines;
	}

	/**
	 * 数值加粗亮色、单位（" tps"）压暗，对齐 tps-corner-bars.html 的主次排版。
	 * 流光开启时不走这里（整段流光本身已有层次）。
	 */
	private paintTpsText(text: string): string {
		const sp = text.lastIndexOf(" ");
		if (sp <= 0) return `\x1b[1m${this.borderColor(text)}\x1b[22m`;
		const num = text.slice(0, sp);
		const unit = text.slice(sp); // 含前导空格
		return `\x1b[1m${this.borderColor(num)}\x1b[22m\x1b[2m${this.borderColor(unit)}\x1b[22m`;
	}

	/**
	 * 圆角后内容整体右移（左 │ + 提示符），基类的鼠标命中测试要跟着平移，
	 * 否则点击定位会差几格。行坐标不变。
	 */
	override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const pw = promptWidth();
		const framed = this.frameStyle() === "rounded" && event.width >= 4 + pw;
		const shift = pw + (framed ? 1 : 0);
		if (shift === 0) {
			return super.handleMouse(event);
		}
		return super.handleMouse({
			...event,
			x: event.x - shift,
			width: event.width - pw - (framed ? 2 : 0),
		});
	}

	/**
	 * pi 在每次开始 streaming 时 new 一个 WorkingStatusIndicator，
	 * 并用 editor.borderColor 生成的同一个 colorFn 给 spinner 和文案上色。
	 * Loader 实例上其实有 spinnerColorFn / messageColorFn 两个独立字段，
	 * 在交给基类前替换掉它们，working 就能和边框不同色。
	 * 只动 kind === "working" 的情况，retry / compaction 保持原样。
	 */
	override setWorkingStatusIndicator(indicator?: unknown): void {
		const target = indicator as WorkingIndicatorLike | undefined;
		if (target && target.kind === "working") {
			const spinnerHex = WORKING_SPINNER_HEX ?? WORKING_HEX;
			const textHex = WORKING_TEXT_HEX ?? WORKING_HEX;
			if (spinnerHex) {
				target.spinnerColorFn = makeColorFn(spinnerHex, this.mode);
			}
			if (textHex) {
				target.messageColorFn = makeColorFn(textHex, this.mode);
			}
			// 换完颜色要重渲染一次，否则当前帧还是旧色。
			target.updateDisplay?.();
		}
		super.setWorkingStatusIndicator(indicator as never);
	}
}

// ─────────────── 收起思考时的单行动态内容（ctrl+T） ───────────────

/**
 * pi 收起思考（ctrl+T）时只画一行静态文案（默认 "Thinking..."，斜体 + thinkingText 色）。
 * 这里把它换成动态的一行。
 *
 * 做法：拦运行时 Container.prototype.addChild，pi 每新建一个 assistant 组件就 hook 它的
 * 实例 updateContent（见 installCollapsedThinking）。pi 在 message_start / 每个 delta /
 * message_end 都会调 updateContent；折叠那段代码会往 contentContainer 里塞一个
 * MouseRegion(Text)。等原方法跑完，按顺序找到这些 MouseRegion，把 MouseRegion 里那层
 * Text（就是 Thinking... 那行）拿来当第一行，再往它下面接一行实时内容——MouseRegion 本身
 * 保留，所以「点一下临时展开单个思考块」照样好使。
 *
 * 注意：pi 的 bin 是 bundle，AssistantMessageComponent 在包内是内联的，跟从包入口
 * import 进来的不是同一个类；所以不能直接 patch 那个 prototype（那样对运行中的 TUI 无效），
 * 只能从运行时实例下手。
 *
 * 只处理 hidden 的思考块；展开状态完全不碰。pi 内部结构若变了，
 * 识别不到就静默退回原生渲染（不会把 TUI 打挂）。
 */
type ThinkingBlockLike = { type?: string; text?: string; thinking?: string };

type ThinkingRun = { text: string; lastIndex: number };

type AssistantComponentLike = {
	contentContainer?: { children?: unknown[] };
	hideThinkingBlock?: boolean;
	isStreaming?: boolean;
	lastMessage?: unknown;
	thinkingVisibilityOverrides?: Map<number, boolean>;
	outputPad?: number;
	updateContent?: (message: unknown, isStreaming?: boolean) => void;
};

type MouseRegionLike = { child?: Component & { text?: string } };

type CollapsedThinkingApplier = (
	component: AssistantComponentLike,
	message: unknown,
	isStreaming: unknown,
) => number | void;

type ThinkingStore = {
	containerPatched?: boolean;
	/** 运行时的显示方式（/dragon 菜单）；未初始化时按 THINKING_MODE_DEFAULT。 */
	mode?: ThinkingMode;
	theme?: Theme;
	/** 每次扩展加载都指向最新代码，所以改上面的常量后 /reload 立即生效。 */
	apply?: CollapsedThinkingApplier;
	/** 诊断用：最近一轮 refresh 里 apply 实际处理了多少个思考块。 */
	blocksHandled?: number;
};

const THINKING_STORE_KEY = Symbol.for("pi-dragon-tui.collapsed-thinking");

/**
 * 存量放在 globalThis 上：prototype 只 patch 一次，而 /reload 会重建整个扩展模块，
 * 这样新模块能把自己的实现和 theme 引用接力进去。
 */
function thinkingStore(): ThinkingStore {
	const holder = globalThis as unknown as Record<symbol, ThinkingStore | undefined>;
	return (holder[THINKING_STORE_KEY] ??= {});
}

/**
 * 按 pi 的分组逻辑收集「连续的 thinking 块」：相邻且内容非空的算一组，
 * 分组顺序与 pi 分配 MouseRegion 的顺序一致（空组 pi 会直接跳过）。
 */
function collectThinkingRuns(content: readonly ThinkingBlockLike[]): ThinkingRun[] {
	const runs: ThinkingRun[] = [];
	for (let i = 0; i < content.length; i++) {
		if (content[i]?.type !== "thinking") continue;
		const blocks: string[] = [];
		for (; i < content.length; i++) {
			const block = content[i];
			if (block?.type !== "thinking") break;
			const text = block.thinking?.trim();
			if (text) blocks.push(text);
		}
		i--;
		if (blocks.length === 0) continue;
		runs.push({ text: blocks.join("\n\n"), lastIndex: i });
	}
	return runs;
}

/**
 * 这组思考后面是否已经出现了新块。有就说明思考块已结束
 * （正文、工具调用参数、或下一组思考都算）。
 */
function hasBlockAfter(content: readonly ThinkingBlockLike[], index: number): boolean {
	return content.length > index + 1;
}

/**
 * 折行：把整段思考文本按终端列宽切成显示行（自然行照旧断开，长行按列硬折）。
 * 渲染时从末尾取 N 行 = "最后 N 行"——流式时最新内容在末尾，写满一行的溢出会
 * 顶开上一行往前滚，2 lines 的两行就都是活的，不再只是最后一行在长。
 */
function wrapToDisplayRows(text: string, width: number): string[] {
	const rows: string[] = [];
	for (const naturalLine of text.split("\n")) {
		const line = naturalLine.trim();
		if (!line) continue;
		const total = visibleWidth(line);
		if (total <= width) {
			rows.push(line);
			continue;
		}
		for (let col = 0; col < total; col += width) {
			rows.push(sliceByColumn(line, col, width, true));
		}
	}
	return rows;
}

/**
 * 单行截断：保留尾部内容，前面用省略号补齐。宽度按终端列算（中文算 2 列、
 * 宽字符不会被切半个）——因为流式时最新内容在末尾，保留尾部才看得到进展。
 */
function tailTruncate(text: string, maxWidth: number, ellipsis = "…"): string {
	const total = visibleWidth(text);
	if (total <= maxWidth) return text;
	const ellipsisWidth = visibleWidth(ellipsis);
	const budget = maxWidth - ellipsisWidth;
	if (budget < 1) {
		return sliceByColumn(text, Math.max(0, total - maxWidth), maxWidth, true);
	}
	return ellipsis + sliceByColumn(text, total - budget, budget, true);
}

/**
 * 折叠块里的实时内容行：样式跟 pi 原生一致（斜体 + thinkingText 色），
 * 行数由显示方式决定（1 line / 2 lines）；完成后在最后一行末尾追加 dim 色的展开提示。
 * 每次渲染都按当前终端宽度把整段文本从末尾重新折行取 N 行 —— 宽度变化、
 * 内容增长都会重排，两行跟着最新内容滚动。
 */
class CollapsedThinkingLine implements Component {
	constructor(
		private readonly text: string,
		private readonly rowCount: number,
		private readonly done: boolean,
		private readonly outputPad: number,
	) {}

	render(width: number): string[] {
		const safeWidth = Math.max(1, Math.floor(width));
		// paddingX 的算法跟 pi-tui 的 Text 一致，保证和正文行左对齐。
		const paddingX = Math.min(
			Math.max(0, this.outputPad),
			Math.max(0, Math.floor((safeWidth - 1) / 2)),
		);
		const contentWidth = Math.max(1, safeWidth - paddingX * 2);

		const theme = thinkingStore().theme;
		const hintPlain = this.done && THINKING_HINT ? ` ${THINKING_HINT}` : "";
		// 太窄就丢提示，优先保住正文那些行。
		const showHint = hintPlain !== "" && contentWidth - visibleWidth(hintPlain) >= 8;
		const hintWidth = showHint ? visibleWidth(hintPlain) : 0;
		const prefix = " ".repeat(paddingX);

		// 按当前内容列宽折行，取最后 rowCount 行 —— 最新内容始终在最后一行。
		const rows = wrapToDisplayRows(this.text, contentWidth);
		const picked = rows.slice(Math.max(0, rows.length - this.rowCount));
		if (picked.length === 0) return [];

		return picked.map((text, index) => {
			const isLast = index === picked.length - 1;
			// 折出来的行宽都已 ≤ contentWidth；只有最后一行要让位给展开提示。
			const bodyPlain = isLast
				? tailTruncate(text, Math.max(1, contentWidth - hintWidth))
				: text;
			const body = theme ? theme.italic(theme.fg("thinkingText", bodyPlain)) : bodyPlain;
			const hint =
				isLast && showHint ? (theme ? theme.fg("dim", hintPlain) : hintPlain) : "";
			const line = prefix + body + hint;
			return line + " ".repeat(Math.max(0, safeWidth - visibleWidth(line)));
		});
	}

	invalidate(): void {}
}

/**
 * 折叠时的多行块：
 *   第一行  Thinking...（pi 原生的那条标题）
 *   下面 N 行  实时内容（1 line / 2 lines），最后一行末尾 … (ctrl+t 展开)
 *
 * 第一行直接沿用 pi 自己的 Text 组件，所以 setHiddenThinkingLabel() /
 * 主题切换都不用我们管；我们只往下多接几行。
 */
class CollapsedThinkingBlock implements Component {
	constructor(
		private readonly label: Component,
		private readonly content: Component,
	) {}

	render(width: number): string[] {
		return [...this.label.render(width), ...this.content.render(width)];
	}

	invalidate(): void {
		this.label.invalidate();
		this.content.invalidate();
	}
}

/** MouseRegion 的 child 是私有的，这里只按结构认，避免依赖 pi-tui 的实例身份。 */
function isMouseRegionLike(value: unknown): value is MouseRegionLike {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Record<string, unknown>;
	return (
		typeof candidate["render"] === "function" &&
		"child" in candidate &&
		"onMouse" in candidate &&
		!("children" in candidate)
	);
}

/**
 * 原方法跑完后，按当前显示方式给每个 collapsed 思考块的 pi 原生 "Thinking..." 下面接实时内容：
 *   "line1"  → 接 1 行
 *   "line2"  → 接 2 行
 *   "hidden" → 不接，保持 pi 原生的单行 "Thinking..."（直接返回）
 * 展开状态（ctrl+T 摊开 / 点单个块）一律不动。
 */
function applyCollapsedThinking(
	component: AssistantComponentLike,
	message: unknown,
	isStreaming: unknown,
): number {
	const mode = thinkingStore().mode;
	// hidden = 只留 pi 原生那行，什么都不用包。
	if (mode !== "line1" && mode !== "line2") return 0;
	const lineCount = mode === "line2" ? 2 : 1;
	const content = (message as { content?: readonly ThinkingBlockLike[] } | undefined)?.content;
	const children = component.contentContainer?.children;
	if (!Array.isArray(content) || !Array.isArray(children)) return 0;

	const runs = collectThinkingRuns(content);
	if (runs.length === 0) return 0;

	const streaming =
		typeof isStreaming === "boolean" ? isStreaming : component.isStreaming === true;
	const hideAll = component.hideThinkingBlock === true;
	const overrides = component.thinkingVisibilityOverrides;
	const pad = typeof component.outputPad === "number" ? component.outputPad : 1;

	let runIndex = 0;
	let applied = 0;
	for (const child of children) {
		if (!isMouseRegionLike(child)) continue;
		const run = runs[runIndex];
		runIndex += 1;
		if (!run) break;
		// 与 pi 一致：单块点击过的临时显示状态优先于全局折叠开关。
		// 展开的思考块本来就是原生 Markdown，两种模式都原样留着。
		if (!(overrides?.get(runIndex - 1) ?? hideAll)) continue;

		const inner = child.child;
		if (!inner || typeof inner.text !== "string") continue;

		const done = !streaming || hasBlockAfter(content, run.lastIndex);
		// 把整段文本交给行组件，渲染时再按终端宽度折行取最后 N 行 —— 这样两行
		// 都跟着流式内容滚动，而不是固定旧行 + 只有最后一行在长。
		if (!run.text.trim()) continue;
		child.child = new CollapsedThinkingBlock(
			inner as unknown as Component,
			new CollapsedThinkingLine(run.text, lineCount, done, pad),
		);
		applied += 1;
	}
	return applied;
}

/** 实例上的 hook 标记，避免同一个组件被包两层。 */
const ASSISTANT_HOOK = Symbol.for("pi-dragon-tui.assistant-hooked");

/** 沿原型链找到定义 addChild 的那层（运行时的 Container.prototype）。 */
function findAddChildPrototype(value: unknown): Record<string, unknown> | undefined {
	let proto: unknown = value ? Object.getPrototypeOf(value) : undefined;
	while (proto && proto !== Object.prototype) {
		if (Object.prototype.hasOwnProperty.call(proto, "addChild")) {
			return proto as Record<string, unknown>;
		}
		proto = Object.getPrototypeOf(proto);
	}
	return undefined;
}

/** 万一 tui 本身不是 Container，就在它的组件树里再找一层。 */
function findAddChildPrototypeInTree(root: unknown): Record<string, unknown> | undefined {
	const seen = new Set<unknown>();
	const stack: unknown[] = [root];
	while (stack.length > 0) {
		const node = stack.pop();
		if (!node || typeof node !== "object" || seen.has(node)) continue;
		seen.add(node);
		const found = findAddChildPrototype(node);
		if (found) return found;
		const children = (node as { children?: unknown }).children;
		if (Array.isArray(children)) stack.push(...children);
	}
	return undefined;
}

/**
 * 按结构认助理消息组件。bundle 里是内联类，靠 import 进来的类身份对不上，
 * 所以只能看字段：contentContainer + hideThinkingBlock + updateContent。
 */
function isAssistantComponent(value: unknown): value is AssistantComponentLike {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Record<string, unknown>;
	if (typeof candidate["updateContent"] !== "function") return false;
	if (!candidate["contentContainer"] || typeof candidate["contentContainer"] !== "object") {
		return false;
	}
	return "hideThinkingBlock" in candidate && "thinkingVisibilityOverrides" in candidate;
}

/** 把单个助理组件的 updateContent 包一层：原方法跑完后再套上我们的折叠渲染。 */
function hookAssistantComponent(component: unknown): void {
	if (!isAssistantComponent(component)) return;
	const comp = component as AssistantComponentLike & Record<string | symbol, unknown>;
	if (comp[ASSISTANT_HOOK]) return;

	const original = Object.getPrototypeOf(comp)?.updateContent ?? comp.updateContent;
	if (typeof original !== "function") return;

	comp["updateContent"] = function (
		this: AssistantComponentLike,
		message: unknown,
		isStreaming?: boolean,
	): void {
		(original as (m: unknown, s?: boolean) => void).call(this, message, isStreaming);
		try {
			const handled = thinkingStore().apply?.(this, message, isStreaming);
			if (typeof handled === "number" && handled > 0) {
				const store = thinkingStore();
				store.blocksHandled = (store.blocksHandled ?? 0) + handled;
			}
		} catch {
			// pi 内部结构变了就静默退回原生渲染。
		}
	};
	comp[ASSISTANT_HOOK] = true;

	// 恢复会话时组件是带着 message 构造的（构造里已经渲染过一次静态文案），补跑一次。
	const lastMessage = comp["lastMessage"];
	if (lastMessage && typeof comp.updateContent === "function") {
		comp.updateContent(lastMessage, comp["isStreaming"] === true);
	}
}

/**
 * 拦下运行时 Container.prototype.addChild：pi 每新建一个 assistant 组件都会
 * 经 addChild，趁那一刻 hook 实例。
 */
function patchContainerAddChild(tui: unknown): void {
	const store = thinkingStore();
	if (store.containerPatched) return;

	const proto = findAddChildPrototype(tui) ?? findAddChildPrototypeInTree(tui);
	if (!proto) return;
	const original = proto["addChild"];
	if (typeof original !== "function") return;

	proto["addChild"] = function (this: unknown, component: unknown): unknown {
		try {
			hookAssistantComponent(component);
		} catch {
			// 静默
		}
		return (original as (c: unknown) => unknown).call(this, component);
	};
	store.containerPatched = true;
}

/**
 * 装 hook。
 *
 * 关键：运行中的 pi 是 bundle（bin = dist/bundle/cli.js），它的
 * AssistantMessageComponent 是包内内联的一份，跟从包入口 import 进来的不是同一个类对象。
 * 所以只 patch import 的那份 prototype 对正在跑的 TUI 无效——必须从运行时实例下手：
 * 从 tui 沿原型链拿到真正的 Container.prototype，拦 addChild，逐个 hook 实例。
 * 这样打包/未打包两种运行方式都能覆盖。
 */
function installCollapsedThinking(tui: unknown): void {
	const store = thinkingStore();
	// 每次加载（含 /reload）都指向最新代码，改常量即时生效。
	store.apply = applyCollapsedThinking;
	// 显示方式：配置文件里存过就用存的，否则用常量默认；/dragon 菜单改的就是它。
	store.mode = readSavedThinkingMode() ?? THINKING_MODE_DEFAULT;
	patchContainerAddChild(tui);
	// /reload 时历史消息早就 addChild 完了，拦不到；直接扫一遍现有树补 hook。
	hookExistingComponents(tui);
}

/** 重画已渲染的助理组件，让新的显示方式立即生效；返回命中的助理组件数（诊断用）。 */
function refreshCollapsedThinking(tui: unknown): number {
	const seen = new Set<unknown>();
	const stack: unknown[] = [tui];
	let touched = 0;
	while (stack.length > 0) {
		const node = stack.pop();
		if (!node || typeof node !== "object" || seen.has(node)) continue;
		seen.add(node);
		if (isAssistantComponent(node)) {
			touched += 1;
			try {
				(node as { invalidate?: () => void }).invalidate?.();
			} catch {
				// 静默
			}
		}
		pushChildren(stack, node);
	}
	// 让 TUI 立刻重画。
	(tui as { requestRender?: (force?: boolean) => void }).requestRender?.(true);
	return touched;
}

/** 把组件的子节点入栈；用循环 push 避开超长数组的 spread 上限。 */
function pushChildren(stack: unknown[], node: unknown): void {
	const children = (node as { children?: unknown }).children;
	if (!Array.isArray(children)) return;
	for (const child of children) stack.push(child);
}

/** 扫一遍已有组件树，给已经渲染出来的助理组件补 hook。 */
function hookExistingComponents(root: unknown): void {
	const seen = new Set<unknown>();
	const stack: unknown[] = [root];
	while (stack.length > 0) {
		const node = stack.pop();
		if (!node || typeof node !== "object" || seen.has(node)) continue;
		seen.add(node);
		try {
			hookAssistantComponent(node);
		} catch {
			// 静默
		}
		pushChildren(stack, node);
	}
}

// ── 模块加载即接线（不依赖 session_start 时序）──
//
// pi 用 jiti 重新加载扩展时（/reload 或重启），老的 addChild hook 还挂在
// Container.prototype 上，它每次都读全局 store 里的 apply/mode。
// 所以模块一加载就把最新实现和配好的模式接进去 —— 万一这次加载没走到
// session_start / setEditorComponent（那才是 installCollapsedThinking 的入口），
// 也不会出现「新命令 + 旧 apply」这种选了 2 lines 却只有一行的错配。
{
	const store = thinkingStore();
	store.apply = applyCollapsedThinking;
	store.mode = readSavedThinkingMode() ?? THINKING_MODE_DEFAULT;
}

// ───────────────────────────── 注册 ─────────────────────────────

export default function (pi: ExtensionAPI) {
	// 当前配色：index.ts 的 BORDER_HEX 起步，被 /dragon 记住的选择覆盖。
	const border = new BorderColor(readSavedHex() ?? BORDER_HEX);
	// 当前边框样式：默认 FRAME_STYLE_DEFAULT（圆角），被 /dragon 菜单记住的选择覆盖。
	let frameStyle: FrameStyle = readSavedFrameStyle() ?? FRAME_STYLE_DEFAULT;
	// 留着给 /dragon 换色后主动重绘，不然要等下一次按键才看到新颜色。
	let currentTui: TUI | undefined;
	// 同上：换色后按新颜色重画状态栏里的 TPS（TPS 那一段初始化时赋值）。
	let repaintTpsStatus: ((ctx: ExtensionContext) => void) | undefined;

	/** 应用配色：改内存 → 重绘 → 落盘。 */
	const applyColor = (hex: string, label: string, ctx: ExtensionContext): void => {
		border.setHex(hex);
		// 只让当前这一帧重画：边框 / 提示符 / spinner 立刻换色。
		currentTui?.requestRender(true);
		repaintTpsStatus?.(ctx);

		const err = saveHex(hex);
		ctx.ui.notify(
			err
				? `Border → ${label}, but saving the config failed: ${err}`
				: `Border → ${label} (saved)`,
			err ? "warning" : "info",
		);
	};

	/** 应用边框样式：改内存 → 重绘 → 落盘。editor 与 custom 弹框读的是同一个变量。 */
	const applyFrameStyle = (style: FrameStyle, ctx: ExtensionContext): void => {
		frameStyle = style;
		currentTui?.requestRender(true);

		const err = saveFrameStyle(style);
		ctx.ui.notify(
			err
				? `Frame → ${FRAME_STYLE_LABELS[style]}, but saving the config failed: ${err}`
				: `Frame → ${FRAME_STYLE_LABELS[style]} (saved)`,
			err ? "warning" : "info",
		);
	};

	/** 应用提示符字形：改内存 → 重绘 → 落盘。promptWidth 跟着变，缩进自动对齐。 */
	const applyPromptGlyph = (glyph: PromptGlyph, ctx: ExtensionContext): void => {
		promptGlyph = glyph;
		currentTui?.requestRender(true);

		const err = savePromptGlyph(glyph);
		ctx.ui.notify(
			err
				? `Prompt glyph → ${PROMPT_GLYPH_LABELS[glyph]}, but saving the config failed: ${err}`
				: `Prompt glyph → ${PROMPT_GLYPH_LABELS[glyph]} (saved)`,
			err ? "warning" : "info",
		);
	};

	/** 写入「收起思考」显示方式：改内存 → 重绘 → 落盘。返回保存错误与重绘诊断（无错为 undefined）。 */
	const setCollapsedThinking = (
		mode: ThinkingMode,
	): { err?: string; components: number; blocks: number } => {
		const store = thinkingStore();
		store.mode = mode;
		const err = saveThinkingMode(mode);
		store.blocksHandled = 0;
		const components = refreshCollapsedThinking(currentTui);
		return { err, components, blocks: store.blocksHandled ?? 0 };
	};

	// ── /dragon：设置菜单（配色 / 边框样式 / 折叠思考 / 输入框提示符）。
	//    旧的 /dragon <后缀> 子命令已全部取消：带任何参数都只打开菜单，不提示。 ──
	pi.registerCommand("dragon", {
		description:
			"Dragon TUI settings: border color, frame style, collapsed thinking, prompt glyph, TPS",
		handler: async (_args, ctx) => {
			// 走 ctx.ui.custom() 而不是 ctx.ui.select()：内置 select 不经过 custom()，
			// 套不上圆角框（见 picker.ts 顶部注释）。
			// 当前配色用名字表示；万一配置里是手写的自定义 hex 才回退到 hex。
			const current = PALETTES.find((p) => p.hex === border.hex);
			// 菜单自己不关：选色 / 切换开关即时生效，Esc 才退出。
			await ctx.ui.custom<void>(
				(_tui, theme, _keybindings, done) =>
					new DragonMenu(
						{
							theme,
							colorValue: current ? `${current.key} · ${current.en}` : border.hex,
							colors: PALETTES.map((p) => ({
								key: p.key,
								label: `${p.key} · ${p.en}`,
							})),
							frameStyle,
							promptGlyph,
							thinkingMode: thinkingStore().mode ?? THINKING_MODE_DEFAULT,
							// TPS_ENABLED = false 时整项不出现（不传 = 菜单里没有这一行）。
							...(TPS_ENABLED
								? {
									tps: tpsMode,
									onTps: (mode: TpsMode) => applyTpsSetting(mode, ctx),
								}
								: {}),
							onColor: (key) => {
								const target = PALETTES.find((p) => p.key === key);
								if (target) {
									applyColor(target.hex, `${target.key} · ${target.en}`, ctx);
								}
							},
							onFrameStyle: (style) => {
								applyFrameStyle(style, ctx);
							},
							onPromptGlyph: (glyph) => {
								applyPromptGlyph(glyph, ctx);
							},
							onThinking: (mode) => {
								setCollapsedThinking(mode);
							},
						},
						done,
					),
			);
		},
	});
	// ── working 文案随机化（像 Claude Code 那样）──
	let rotateTimer: ReturnType<typeof setInterval> | undefined;

	const stopRotating = () => {
		if (rotateTimer !== undefined) {
			clearInterval(rotateTimer);
			rotateTimer = undefined;
		}
	};

	const pickWord = () =>
		`${WORKING_WORDS[Math.floor(Math.random() * WORKING_WORDS.length)]!}${WORKING_SUFFIX}`;

	// 每轮开始先随机一个词；需要的话再开个定时器持续轮换。
	pi.on("turn_start", (_event, ctx) => {
		if (WORKING_WORDS.length === 0) return;
		ctx.ui.setWorkingMessage(pickWord());
		stopRotating();
		if (WORKING_ROTATE_MS > 0) {
			rotateTimer = setInterval(
				() => ctx.ui.setWorkingMessage(pickWord()),
				WORKING_ROTATE_MS,
			);
		}
	});

	// 一轮结束就停掉轮换，省得空闲时还在空转。
	pi.on("agent_end", () => stopRotating());

	// ── TPS：底部状态栏的生成速度统计（流式实时 / 停下显示会话平均）──
	// 走 ctx.ui.setStatus()，占扩展状态那一行；原生 footer 的 ↑↓ 统计行不动。
	// 颜色跟边框同一个源（border.paint），所以 /dragon 换色后这里跟着变。

	// 菜单选中的显示方式：存过以存的为准，否则 TPS_DEFAULT（默认 corner）。
	let tpsMode: TpsMode = readSavedTps() ?? TPS_DEFAULT;
	/** 真的要算 / 显示吗：编译期总闸 × 菜单开关。 */
	const tpsOn = (): boolean => TPS_ENABLED && tpsMode !== "off";
	/** corner 档：画在输入框顶边框右上角，状态栏不占行。 */
	const tpsCorner = (): boolean => tpsMode === "corner";

	let tpsStartMs: number | undefined;
	let tpsLastRenderMs = 0;
	// 当前显示的数值，换色时要拿它用新颜色重画一次。
	let tpsShownValue: number | undefined;
	// 会话级累计：tokens 与「纯生成时间」之和（不含 TTFT，也不含等工具 / 等网络的时间）。
	let tpsSumTokens = 0;
	let tpsSumSeconds = 0;

	// Agent loop 期间（含等模型 / 等工具）右上角持续流光；agent_end 后再停。
	let agentLoopActive = false;
	let tpsShimmerStart: number | undefined;
	let tpsShimmerTimer: ReturnType<typeof setInterval> | undefined;

	const stopTpsShimmer = (): void => {
		if (tpsShimmerTimer !== undefined) {
			clearInterval(tpsShimmerTimer);
			tpsShimmerTimer = undefined;
		}
		tpsShimmerStart = undefined;
	};

	const startTpsShimmer = (): void => {
		if (tpsShimmerTimer !== undefined) return;
		tpsShimmerStart = Date.now();
		tpsShimmerTimer = setInterval(() => currentTui?.requestRender(true), RADIUS_FRAME_MS);
		tpsShimmerTimer.unref?.();
	};

	const tpsText = (value: number): string =>
		`${TPS_PREFIX}${formatTps(value)}${tpsCorner() ? TPS_SUFFIX_CORNER : TPS_SUFFIX}`;

	const writeTps = (ctx: ExtensionContext, value: number | undefined): void => {
		tpsShownValue = value;
		if (tpsCorner()) {
			// 右上角模式：状态栏那行让位，触发热重绘让编辑器重新取数。
			ctx.ui.setStatus(TPS_KEY, undefined);
			currentTui?.requestRender(true);
			return;
		}
		ctx.ui.setStatus(TPS_KEY, value === undefined ? undefined : border.paint(tpsText(value)));
	};

	// 换配色后重画 TPS，否则那一行要等到下一条消息才变色。
	repaintTpsStatus = (ctx) => {
		if (!tpsOn() || tpsShownValue === undefined) return;
		if (tpsCorner()) {
			// 编辑器每帧用 borderColor（同一个可变着色器）重新着色。
			currentTui?.requestRender(true);
			return;
		}
		ctx.ui.setStatus(TPS_KEY, border.paint(tpsText(tpsShownValue)));
	};

	/** 停下（消息结束 / 整轮结束）时显示：会话累计 tokens ÷ 累计纯生成时间。 */
	const writeSessionAverage = (ctx: ExtensionContext): void => {
		if (tpsSumSeconds <= 0 || tpsSumTokens <= 0) return;
		writeTps(ctx, tpsSumTokens / tpsSumSeconds);
	};

	/**
	 * 应用 TPS 显示方式：改内存 → 立即重画 / 清空状态栏 → 落盘。
	 * 切到 status / corner 时，本会话已有累计就马上显示平均值，否则等下个 token。
	 */
	const applyTpsSetting = (mode: TpsMode, ctx: ExtensionContext): void => {
		tpsMode = mode;
		stopTpsShimmer();
		if (!tpsOn()) {
			// 关掉：状态栏 / 右上角立刻消失，但累计值留着，再打开还能用。
			tpsShownValue = undefined;
			ctx.ui.setStatus(TPS_KEY, undefined);
			currentTui?.requestRender(true);
		} else if (tpsCorner()) {
			ctx.ui.setStatus(TPS_KEY, undefined);
			writeSessionAverage(ctx);
			currentTui?.requestRender(true);
			if (TPS_SHIMMER_ENABLED && agentLoopActive) startTpsShimmer();
		} else {
			writeSessionAverage(ctx);
			if (tpsShownValue !== undefined) repaintTpsStatus?.(ctx);
			currentTui?.requestRender(true);
		}

		const err = saveTps(mode);
		const label = TPS_MODE_LABELS[mode];
		ctx.ui.notify(
			err ? `TPS → ${label}, but saving the config failed: ${err}` : `TPS → ${label} (saved)`,
			err ? "warning" : "info",
		);
	};

	// Agent loop 开始：右上角流光开始（整轮期间不停，包括等工具 / 等网络）。
	pi.on("agent_start", () => {
		agentLoopActive = true;
		if (TPS_SHIMMER_ENABLED && tpsOn() && tpsCorner()) {
			startTpsShimmer();
			currentTui?.requestRender(true);
		}
	});

	// 新一轮只重置当条消息的计时、不清空显示：会话累计值保留（中途不消失），
	// 首个 token 到了再重新计时；只有 session_start（新会话 / 切会话）才真正清掉。
	pi.on("turn_start", () => {
		if (!tpsOn()) return;
		tpsStartMs = undefined;
		tpsLastRenderMs = 0;
	});

	pi.on("message_update", (event, ctx) => {
		if (!tpsOn()) return;
		const ev = event.assistantMessageEvent;
		if (ev.type !== "text_delta" && ev.type !== "thinking_delta" && ev.type !== "toolcall_delta") {
			return;
		}

		const now = Date.now();
		// 第一个 delta 只记起点（TTFT 不计入），之后按节流刷新。
		if (tpsStartMs === undefined) tpsStartMs = now;
		if (now - tpsLastRenderMs < TPS_REFRESH_MS) return;

		const tokens = countOutputTokens(ev.partial as unknown as AssistantMessageLike);
		const seconds = (now - tpsStartMs) / 1000;
		if (tokens <= 0 || seconds < TPS_MIN_SECONDS) return;

		tpsLastRenderMs = now;
		writeTps(ctx, tokens / seconds);
	});

	// 一条 assistant 消息结束：把这轮的 tokens 与纯生成秒数累进会话，
	// 然后显示整个会话的平均速度 —— 停下时看到的就是平均值。
	pi.on("message_end", (event, ctx) => {
		if (!tpsOn()) return;
		const message = event.message as unknown as AssistantMessageLike;
		if (message.role !== "assistant" || tpsStartMs === undefined) return;

		const seconds = (Date.now() - tpsStartMs) / 1000;
		const tokens = countOutputTokens(message);
		tpsStartMs = undefined;
		if (tokens <= 0 || seconds <= 0) return;
		tpsSumTokens += tokens;
		tpsSumSeconds += seconds;
		writeSessionAverage(ctx);
	});

	// 整轮结束再确认一次平均值（中途 abort / 没有 message_end 时也保证对得上）。
	pi.on("agent_end", (_event, ctx) => {
		agentLoopActive = false;
		stopTpsShimmer();
		if (tpsOn()) writeSessionAverage(ctx);
		if (tpsCorner()) currentTui?.requestRender(true);
	});

	pi.on("session_start", (_event, ctx) => {
		if (WORKING_WORDS.length === 0 && WORKING_TEXT) {
			ctx.ui.setWorkingMessage(WORKING_TEXT);
		}

		// 新会话/切会话：清掉上一条会话遗留的 TPS 与会话累计。
		agentLoopActive = false;
		stopTpsShimmer();
		if (tpsOn()) {
			tpsSumTokens = 0;
			tpsSumSeconds = 0;
			writeTps(ctx, undefined);
		} else {
			tpsShownValue = undefined;
			ctx.ui.setStatus(TPS_KEY, undefined);
		}

		const mode = ctx.ui.theme.getColorMode() as ColorMode;
		border.setMode(mode);

		// 收起思考（ctrl+T）时的显示方式：装 hook，并接上当前主题（主题单例是活的）。
		thinkingStore().theme = ctx.ui.theme;

		// 包装共享的 ctx.ui.custom，之后任何扩展的 custom 弹框都会被套上边框。
		// /reload 会重建 uiContext，所以每次 session_start 都要重新装一遍（幂等）。
		if (ROUNDED_ENABLED) {
			// border 用和输入框边框同一个色源，两者永远同色、且跟着 /dragon 变。
			installRoundedCustom(ctx.ui, ctx.ui.theme, {
				...ROUNDED_CONFIG,
				border: border.paint,
				// 传 getter：/dragon 菜单切完，之后打开的弹框立即用新样式。
				frameStyle: () => frameStyle,
			});
		}
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			currentTui = tui;
			// 这里能拿到运行时 TUI 实例，正好用来装收起思考的 hook（从 Container.prototype 拦 addChild）。
			installCollapsedThinking(tui);
			return new FixedBorderEditor(
				tui,
				theme,
				keybindings,
				border.paint,
				mode,
				() => frameStyle,
				() =>
					tpsOn() && tpsCorner() && tpsShownValue !== undefined
						? tpsText(tpsShownValue)
						: undefined,
				() =>
					TPS_SHIMMER_ENABLED &&
					tpsShimmerStart !== undefined &&
					tpsOn() &&
					tpsCorner() &&
					tpsShownValue !== undefined
						? Date.now() - tpsShimmerStart
						: undefined,
			);
		});
	});
}
