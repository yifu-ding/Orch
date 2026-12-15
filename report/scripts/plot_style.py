"""report skill 的统一绘图入口。

用法：调用方只提供数据与标签，不要在这里之外改颜色、字号、网格、图例、
导出参数。需要新图型时，在本文件里加一个函数，不要在报告脚本里手写样式。

最常用的三种写法：

    from plot_style import quick_bar, quick_line, save, figure, grouped_bar

    # 1) 一张分组柱状图，直接出图
    quick_bar(
        "/path/fig1.png",
        categories=["A", "B", "C"],
        series={"方法一": [1.0, 2.0, 3.0], "方法二": [0.9, 1.8, 2.7]},
        ylabel="六项宏平均（%）",
        note="6 个冻结测点，单 seed",
    )

    # 2) 折线
    quick_line("/path/fig2.png", x=[100, 200, 300],
               series={"RTNE": [31.5, 31.0, 30.9]}, ylabel="宏平均（%）")

    # 3) 自己搭多面板
    fig, axes = figure(1, 2, figsize=(13, 5))
    grouped_bar(axes[0], ["p1", "p2"], {"Ours": [1.2, 1.1]}, ylabel="Wgrad 相对 L2")
    grouped_bar(axes[1], ["p1", "p2"], {"Ours": [0.9, 1.0]}, ylabel="Dgrad 相对 L2")
    save(fig, "/path/fig3.png")
"""

from __future__ import annotations

import os
from typing import Dict, Iterable, Optional, Sequence, Union

import numpy as np
import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402

__all__ = [
    "PALETTE",
    "figure",
    "grouped_bar",
    "line_series",
    "stacked_bar",
    "errorbar_grouped",
    "plain_bar",
    "grouped_stack",
    "scatter_plot",
    "ref_hline",
    "footnote",
    "panel_title",
    "legend",
    "finish_axis",
    "save",
    "quick_bar",
    "quick_line",
]

# ---------------------------------------------------------------- 样式（勿改）

FONT = "/Users/yifuding/Library/Fonts/SmileySans-Oblique.ttf"

PALETTE = [
    "#6498F1",  # 蓝
    "#E893BA",  # 粉
    "#81C586",  # 绿
    "#E19061",  # 橙
    "#F2D570",  # 黄
    "#1CB3B0",  # 青绿（超过五个系列时启用）
    "#F1895E",  # 珊瑚（同上）
]
TEXT = "#0b0b0b"
SUB = "#52514e"
GRID = "#e4e3df"
NOTE = "#526170"
BASE = "#c9c8c2"   # 堆叠柱的公共底座（FP32 基准之类）

DPI_SAVE = 180
MAX_BAR_INCH = 0.36
GAP_IN = 0.6      # 相邻分类组之间的留白（英寸）
L_CHROME = 1.0    # 图左缘到坐标区（y 刻度 + y 轴标题，英寸）
W_CHROME = 0.85   # 相邻面板之间留给 y 刻度和标题的宽（英寸）
R_CHROME = 0.08
_STYLED = False


def _apply_style() -> None:
    """注册字体并设置全局 rcParams，只执行一次。"""
    global _STYLED
    if _STYLED:
        return
    if os.path.exists(FONT):
        from matplotlib import font_manager
        from matplotlib.font_manager import FontProperties

        addfont = getattr(font_manager, "addfont", None) or font_manager.fontManager.addfont
        addfont(FONT)
        plt.rcParams["font.family"] = FontProperties(fname=FONT).get_name()
    plt.rcParams.update(
        {
            "axes.unicode_minus": False,
            "axes.edgecolor": SUB,
            "axes.labelcolor": TEXT,
            "axes.linewidth": 0.8,
            "xtick.color": SUB,
            "ytick.color": SUB,
            "text.color": TEXT,
            "figure.facecolor": "white",
            "axes.facecolor": "white",
            "savefig.facecolor": "white",
        }
    )
    _STYLED = True


def _auto_fmt(values: Iterable[float]) -> str:
    """按数值量级选小数位：≥100 两位，≥1 三位，其余三位有效数字。"""
    peak = max((abs(float(v)) for v in values if v is not None), default=0.0)
    if peak >= 100:
        return "{:.2f}"
    if peak >= 1:
        return "{:.3f}"
    return "{:.2e}"


def _pct_fmt(fmt: str) -> str:
    """把 "{:.3f}" 这类 str.format 写法转成 bar_label 需要的 "%" 写法。"""
    if fmt.startswith("%"):
        return fmt
    body = fmt.strip("{}")
    if body.startswith(":"):
        body = body[1:]
    return "%" + body


def _color(i: int) -> str:
    return PALETTE[i % len(PALETTE)]


def _axes_w_in(ax) -> float:
    """坐标区当前的实际宽度（英寸）。"""
    return ax.figure.get_figwidth() * ax.get_position().width


def _slot_in(ax, n_cat: int) -> float:
    """一个分类槽位在画布上的实际宽度（英寸）。x 范围固定为 n_cat 个槽。"""
    return _axes_w_in(ax) / max(n_cat, 1)


def _bar_width(ax, n_series: int, n_cat: int, width: float) -> float:
    """单根柱子的宽度（数据单位）。

    先按系列数均分分组宽度，再按物理上限封顶：面板再宽、分类再少，
    单根柱子也不超过 MAX_BAR_INCH 英寸；系列多时自然变细。
    """
    slot = _slot_in(ax, n_cat)
    if slot <= 0:
        return width / max(n_series, 1)
    return min(width / max(n_series, 1), MAX_BAR_INCH / slot)


def _record_pack(
    ax, *, kind: str, n_cat: int, n_series: int, bar_w: float,
    containers, labels, fmt: str, label_size: int, value_labels: bool,
    pos_idx=None, rotate: bool = False, texts=None,
) -> None:
    """记录柱状布局，save() 时据此把画布收窄到内容宽度。

    pos_idx: 每个容器属于分组里的第几个位置（堆叠/单系列不传，grouped
    默认 0..n-1，grouped_stack 每个方法有两个容器所以是 0,0,1,1,…）。
    rotate: 数值标签是否竖排（收窄后重新打标签时要保持一致）。
    texts: 自定义标签文本（每容器一个列表，plain_bar 用），重画时按它来。
    """
    phys = bar_w * _slot_in(ax, n_cat)
    ideal = n_cat * (n_series * phys + GAP_IN)
    ax._ps_pack = dict(
        kind=kind, n_series=n_series, bar_w=bar_w, ideal_w=ideal,
        containers=list(containers), labels=list(labels), fmt=fmt,
        label_size=label_size, value_labels=value_labels,
        pos_idx=list(pos_idx) if pos_idx is not None else list(range(len(containers))),
        rotate=rotate,
        texts=[list(t) for t in texts] if texts is not None else None,
    )


def _compact(fig) -> None:
    """把 1 行柱状图的画布收窄到内容宽度。

    组间距压到 GAP_IN、两侧各留 GAP_IN/2，柱子的物理宽度不变
    （宽度按新坐标区等比放大）。多行或需要更宽的图不动。
    """
    axes = fig.axes
    if not axes:
        return
    packed = [ax for ax in axes if getattr(ax, "_ps_pack", None)]
    if not packed:
        return
    nrows, ncols = axes[0].get_gridspec().get_geometry()
    if nrows != 1:
        return
    fig_w = fig.get_figwidth()
    actual = {ax: _axes_w_in(ax) for ax in axes}
    target = max(ax._ps_pack["ideal_w"] for ax in packed)
    if target >= min(actual[ax] for ax in packed):
        return
    new_w = L_CHROME + ncols * target + (ncols - 1) * W_CHROME + R_CHROME
    if new_w >= fig_w:
        return
    fig.set_size_inches(new_w, fig.get_figheight())
    fig.subplots_adjust(
        left=L_CHROME / new_w, right=1 - R_CHROME / new_w,
        wspace=W_CHROME / target,
    )
    for ax in packed:
        pack = ax._ps_pack
        w_new = pack["bar_w"] * actual[ax] / target
        for ci, cont in enumerate(pack["containers"]):
            j = pack["pos_idx"][ci]
            for pi, rect in enumerate(cont.patches):
                rect.set_width(w_new)
                if pack["kind"] == "grouped":
                    rect.set_x(pi + (j - (pack["n_series"] - 1) / 2) * w_new - w_new / 2)
                else:
                    rect.set_x(pi - w_new / 2)
        for text in pack["labels"]:
            text.remove()
        if pack["value_labels"]:
            new_labels = []
            for ci, cont in enumerate(pack["containers"]):
                if pack["texts"] is not None:
                    new_labels.extend(
                        ax.bar_label(cont, labels=pack["texts"][ci], padding=1,
                                     fontsize=pack["label_size"], color=SUB)
                    )
                else:
                    new_labels.extend(
                        ax.bar_label(
                            cont, padding=1, fontsize=pack["label_size"],
                            fmt=pack["fmt"], color=SUB,
                        )
                    )
            if pack["rotate"]:
                for text in new_labels:
                    text.set_rotation(90)


# ---------------------------------------------------------------- 画布


def figure(nrows: int = 1, ncols: int = 1, figsize: Optional[tuple] = None):
    """建画布并返回 (fig, ax)。单行单列时 ax 不是数组。

    默认画布：每个面板 6.4×4.8 英寸；图上不加总标题。
    """
    _apply_style()
    if figsize is None:
        figsize = (6.4 * ncols, 4.8 * nrows)
    fig, axes = plt.subplots(nrows, ncols, figsize=figsize, dpi=110)
    return fig, axes


def _finish_axis(ax, ylabel: Optional[str], xlabel: Optional[str], rotate: int) -> None:
    if ylabel:
        ax.set_ylabel(ylabel, fontsize=16, labelpad=2)
    if xlabel:
        ax.set_xlabel(xlabel, fontsize=16, labelpad=2)
    ax.tick_params(labelsize=14, length=3, pad=3)
    if rotate:
        ax.tick_params(axis="x", labelrotation=rotate)
    ax.grid(axis="y", alpha=0.25, color=GRID, linewidth=0.8)
    ax.set_axisbelow(True)
    ax.spines[["top", "right"]].set_visible(False)


def _legend(ax, n_series: int, loc: str = "above") -> None:
    """图例默认放在坐标区上方一行，不压数据；loc 可传 upper right 等。"""
    if n_series < 2:
        return
    if loc == "above":
        ax.legend(
            loc="lower center",
            bbox_to_anchor=(0.5, 1.0),
            ncol=max(1, n_series),
            **_LEGEND_COMMON,
        )
    else:
        ax.legend(loc=loc, ncol=max(1, min(n_series, 4)), **_LEGEND_COMMON)


def panel_title(ax, text: str) -> None:
    """多面板图里单个面板的标题：左对齐，字号同轴标题。

    图例在坐标区上方时自动抬高，避免和图例叠在一起（所以要先画图再写标题）。
    """
    pad = 8
    leg = ax.get_legend()
    if leg is not None:
        try:
            bbox = leg.get_bbox_to_anchor()  # 显示坐标
            if bbox is not None:
                top_px = ax.transAxes.transform((0.5, 1.0))[1]
                if abs(bbox.y0 - top_px) < 2.0:  # 图例锚在坐标区顶边
                    pad = 34
        except Exception:
            pass
    ax.set_title(text, loc="left", fontsize=16, color=TEXT, pad=pad)


def legend(ax, loc: str = "above", ncol: Optional[int] = None, **kw) -> None:
    """按统一样式给坐标区加图例（自己搭面板/手画参考线时用）。"""
    common = dict(_LEGEND_COMMON)
    common.update(kw)
    if loc == "above":
        n = ncol or len(ax.get_legend_handles_labels()[1])
        ax.legend(loc="lower center", bbox_to_anchor=(0.5, 1.0), ncol=max(1, n), **common)
    else:
        ax.legend(loc=loc, **common)


def finish_axis(ax, ylabel: Optional[str] = None, xlabel: Optional[str] = None,
                rotate: int = 0) -> None:
    """按统一样式收尾坐标区（自己搭面板时用）。"""
    _finish_axis(ax, ylabel, xlabel, rotate)


_LEGEND_COMMON = dict(
    frameon=False,
    fontsize=14,
    handlelength=1.4,
    handletextpad=0.4,
    columnspacing=1.0,
    labelspacing=0.3,
    borderaxespad=0.2,
)


# ---------------------------------------------------------------- 图型


def grouped_bar(
    ax,
    categories: Sequence[str],
    series: Dict[str, Sequence[float]],
    *,
    ylabel: Optional[str] = None,
    xlabel: Optional[str] = None,
    width: float = 0.8,
    rotate: int = 0,
    fmt: Optional[str] = None,
    value_labels: bool = True,
    label_size: int = 13,
    label_rotate: Optional[bool] = None,
    colors: Optional[Sequence[str]] = None,
    legend_loc: str = "above",
):
    """分类分组柱状图。

    categories: 横轴分类；series: {系列名: 每个分类一个数}，顺序即配色顺序；
    colors: 可选的每系列颜色（长度同 series），缺省用调色板顺序。
    数值标签横排放不下（比相邻柱距宽）时自动竖排。
    """
    _apply_style()
    names = list(series.keys())
    n = len(names)
    n_cat = len(categories)
    x = np.arange(n_cat, dtype=float)
    bar_w = _bar_width(ax, n, n_cat, width)
    all_vals = [v for vals in series.values() for v in vals]
    label_fmt = _pct_fmt(fmt or _auto_fmt(all_vals))
    peak = max((abs(float(v)) for v in all_vals if v is not None), default=0.0)
    sample = label_fmt % peak
    pitch_in = bar_w * _slot_in(ax, n_cat)
    rotate_labels = label_rotate if label_rotate is not None else (
        len(sample) * label_size * 0.55 / 72.0 > pitch_in
    )

    containers, labels = [], []
    for i, name in enumerate(names):
        offset = (i - (n - 1) / 2) * bar_w - bar_w / 2
        bars = ax.bar(
            x + offset,
            series[name],
            width=bar_w,
            label=name,
            color=colors[i] if colors else _color(i),
            edgecolor="white",
            linewidth=0.6,
            zorder=3,
        )
        containers.append(bars)
        if value_labels:
            labels.extend(
                ax.bar_label(bars, padding=1, fontsize=label_size, fmt=label_fmt, color=SUB)
            )
    if value_labels and rotate_labels:
        for text in labels:
            text.set_rotation(90)
        lo, hi = ax.get_ylim()
        ax.set_ylim(lo, hi + 0.12 * (hi - lo))  # 竖排标签需要更高的头顶空间

    ax.set_xticks(x)
    ax.set_xticklabels(categories)
    ax.set_xlim(-0.5, n_cat - 0.5)
    _finish_axis(ax, ylabel, xlabel, rotate)
    _legend(ax, n, legend_loc)
    _record_pack(
        ax, kind="grouped", n_cat=n_cat, n_series=n, bar_w=bar_w,
        containers=containers, labels=labels, fmt=label_fmt,
        label_size=label_size, value_labels=value_labels,
        pos_idx=list(range(n)), rotate=rotate_labels and value_labels,
    )
    return ax


def line_series(
    ax,
    x: Sequence[float],
    series: Dict[str, Sequence[float]],
    *,
    ylabel: Optional[str] = None,
    xlabel: Optional[str] = None,
    markers: bool = True,
    marker: str = "o",
    linestyle: str = "-",
    colors: Optional[Sequence[str]] = None,
    annotate_last: bool = False,
    fmt: Optional[str] = None,
    label_size: int = 13,
    legend_loc: str = "above",
):
    """折线图，横轴是连续变量（步数、α、rank）。linestyle="none" 即散点。"""
    _apply_style()
    names = list(series.keys())
    all_vals = [v for vals in series.values() for v in vals]
    label_fmt = fmt or _auto_fmt(all_vals)

    for i, name in enumerate(names):
        ys = series[name]
        ax.plot(
            x,
            ys,
            color=colors[i] if colors else _color(i),
            linewidth=2.0 if i == 0 else 1.6,
            marker=marker if markers else None,
            markersize=4.5,
            linestyle=linestyle,
            label=name,
            zorder=3,
        )
        if annotate_last and ys:
            ax.annotate(
                label_fmt.format(ys[-1]),
                (x[-1], ys[-1]),
                textcoords="offset points",
                xytext=(6, 0),
                fontsize=label_size,
                color=_color(i),
                va="center",
            )

    _finish_axis(ax, ylabel, xlabel, 0)
    _legend(ax, len(names), legend_loc)
    return ax


def stacked_bar(
    ax,
    categories: Sequence[str],
    series: Dict[str, Sequence[float]],
    *,
    ylabel: Optional[str] = None,
    xlabel: Optional[str] = None,
    width: float = 0.6,
    rotate: int = 0,
    legend_loc: str = "above",
):
    """堆叠柱状图，用于「底 + 各方法增量」这类合计。"""
    _apply_style()
    names = list(series.keys())
    n_cat = len(categories)
    x = np.arange(n_cat, dtype=float)
    bar_w = _bar_width(ax, 1, n_cat, width)
    bottom = np.zeros(n_cat, dtype=float)
    containers = []

    for i, name in enumerate(names):
        vals = np.asarray(series[name], dtype=float)
        bars = ax.bar(
            x - bar_w / 2,
            vals,
            width=bar_w,
            bottom=bottom,
            label=name,
            color=_color(i),
            edgecolor="white",
            linewidth=0.6,
            zorder=3,
        )
        containers.append(bars)
        bottom += vals

    ax.set_xticks(x)
    ax.set_xticklabels(categories)
    ax.set_xlim(-0.5, n_cat - 0.5)
    _finish_axis(ax, ylabel, xlabel, rotate)
    _legend(ax, len(names), legend_loc)
    _record_pack(
        ax, kind="stacked", n_cat=n_cat, n_series=1, bar_w=bar_w,
        containers=containers, labels=[], fmt="",
        label_size=8, value_labels=False,
    )
    return ax


def errorbar_grouped(
    ax,
    categories: Sequence[str],
    series: Dict[str, Sequence[float]],
    errors: Dict[str, Sequence[float]],
    *,
    ylabel: Optional[str] = None,
    xlabel: Optional[str] = None,
    width: float = 0.8,
    rotate: int = 0,
    legend_loc: str = "above",
):
    """带误差棒的分组柱状图，errors 与 series 同形（样本标准差）。"""
    _apply_style()
    names = list(series.keys())
    n = len(names)
    x = np.arange(len(categories), dtype=float)
    bar_w = _bar_width(ax, n, len(categories), width)

    for i, name in enumerate(names):
        offset = (i - (n - 1) / 2) * bar_w
        ax.bar(
            x + offset,
            series[name],
            width=bar_w,
            yerr=errors.get(name),
            capsize=3,
            error_kw=dict(elinewidth=0.9, ecolor=SUB),
            label=name,
            color=_color(i),
            edgecolor="white",
            linewidth=0.6,
            zorder=3,
        )

    ax.set_xticks(x)
    ax.set_xticklabels(categories)
    ax.set_xlim(-0.5, len(categories) - 0.5)
    _finish_axis(ax, ylabel, xlabel, rotate)
    _legend(ax, n, legend_loc)
    return ax


def plain_bar(
    ax,
    categories: Sequence[str],
    values: Sequence[Optional[float]],
    *,
    ylabel: Optional[str] = None,
    xlabel: Optional[str] = None,
    colors: Optional[Sequence[str]] = None,
    width: float = 0.62,
    rotate: int = 0,
    fmt: Optional[str] = None,
    value_labels: bool = True,
    label_size: int = 13,
):
    """单系列柱状图，每根柱子可单独指定颜色（values 里的 None 画成空柱不打标签）。"""
    _apply_style()
    n_cat = len(categories)
    x = np.arange(n_cat, dtype=float)
    bar_w = _bar_width(ax, 1, n_cat, width)
    vals = [0 if v is None else v for v in values]
    bars = ax.bar(
        x - bar_w / 2,
        vals,
        width=bar_w,
        color=[colors[i] if colors else _color(0) for i in range(n_cat)],
        edgecolor="white",
        linewidth=0.6,
        zorder=3,
    )

    labels = []
    texts = None
    if value_labels:
        label_fmt = _pct_fmt(fmt or _auto_fmt(vals))
        texts = [label_fmt % v if v is not None else "" for v in values]
        labels = list(ax.bar_label(bars, labels=texts, padding=1,
                                   fontsize=label_size, color=SUB))

    ax.set_xticks(x)
    ax.set_xticklabels(categories)
    ax.set_xlim(-0.5, n_cat - 0.5)
    _finish_axis(ax, ylabel, xlabel, rotate)
    _record_pack(
        ax, kind="plain", n_cat=n_cat, n_series=1, bar_w=bar_w,
        containers=[bars], labels=labels, fmt="",
        label_size=label_size, value_labels=value_labels,
        pos_idx=[0], rotate=False, texts=[texts] if value_labels else None,
    )
    return ax


def grouped_stack(
    ax,
    categories: Sequence[str],
    base: Sequence[float],
    series: Dict[str, Sequence[float]],
    *,
    base_label: str = "基准",
    ylabel: Optional[str] = None,
    xlabel: Optional[str] = None,
    width: float = 0.8,
    rotate: int = 0,
    legend_loc: str = "above",
):
    """分组堆叠柱：每个方法一根柱，底下是共同的 base（灰色 BASE），上面叠该方法增量。"""
    _apply_style()
    names = list(series.keys())
    n = len(names)
    n_cat = len(categories)
    x = np.arange(n_cat, dtype=float)
    bar_w = _bar_width(ax, n, n_cat, width)

    containers, pos_idx = [], []
    for i, name in enumerate(names):
        pos = x + (i - (n - 1) / 2) * bar_w - bar_w / 2
        c0 = ax.bar(pos, base, width=bar_w, color=BASE,
                    label=base_label if i == 0 else None,
                    edgecolor="white", linewidth=0.6, zorder=3)
        c1 = ax.bar(pos, series[name], width=bar_w, bottom=base, label=name,
                    color=_color(i), edgecolor="white", linewidth=0.6, zorder=3)
        containers.extend([c0, c1])
        pos_idx.extend([i, i])

    ax.set_xticks(x)
    ax.set_xticklabels(categories)
    ax.set_xlim(-0.5, n_cat - 0.5)
    _finish_axis(ax, ylabel, xlabel, rotate)
    _legend(ax, n + 1, legend_loc)
    _record_pack(
        ax, kind="grouped", n_cat=n_cat, n_series=n, bar_w=bar_w,
        containers=containers, labels=[], fmt="",
        label_size=13, value_labels=False, pos_idx=pos_idx, rotate=False,
    )
    return ax


def scatter_plot(
    ax,
    series: Dict[str, tuple],
    *,
    ylabel: Optional[str] = None,
    xlabel: Optional[str] = None,
    marker: str = "o",
    size: float = 30,
    alpha: float = 0.85,
    legend_loc: str = "above",
):
    """散点图。series: {系列名: (xs, ys)}，每组点可以有各自的 x。"""
    _apply_style()
    for i, (name, (xs, ys)) in enumerate(series.items()):
        ax.scatter(
            xs,
            ys,
            s=size,
            marker=marker,
            color=_color(i),
            alpha=alpha,
            edgecolor="white",
            linewidth=0.4,
            label=name,
            zorder=3,
        )
    _finish_axis(ax, ylabel, xlabel, 0)
    _legend(ax, len(series), legend_loc)
    return ax


def ref_hline(ax, y: float, text: Optional[str] = None, *, x_frac: float = 0.995):
    """横向参考线（阈值、基准）。文字右对齐画在线上方。"""
    ax.axhline(y, color=SUB, linestyle="--", linewidth=1.0, zorder=2)
    if text:
        ax.text(
            x_frac,
            y,
            text,
            transform=ax.get_yaxis_transform(),
            ha="right",
            va="bottom",
            fontsize=13,
            color=NOTE,
        )


def footnote(fig, text: str) -> None:
    """图下脚注：统计范围、单位、采样条件。"""
    fig.text(0.5, 0.005, text, ha="center", fontsize=13, color=NOTE)


def save(fig, path: str) -> str:
    """按统一参数导出 PNG，返回保存路径。导出前先把画布收窄到内容宽度。"""
    if any(t.get_text() for t in fig.texts):  # 有脚注时给 x 刻度和轴标题让位
        fig.subplots_adjust(bottom=max(fig.subplotpars.bottom, 0.17))
    _compact(fig)
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    fig.savefig(
        path,
        dpi=DPI_SAVE,
        facecolor="white",
        bbox_inches="tight",
        pad_inches=0.05,
    )
    plt.close(fig)
    return path


# ---------------------------------------------------------------- 一步出图


def quick_bar(
    path: str,
    categories: Sequence[str],
    series: Dict[str, Sequence[float]],
    *,
    ylabel: Optional[str] = None,
    xlabel: Optional[str] = None,
    rotate: int = 0,
    width: float = 0.8,
    fmt: Optional[str] = None,
    ref_line: Optional[float] = None,
    ref_text: Optional[str] = None,
    note: Optional[str] = None,
    figsize: Optional[tuple] = None,
) -> str:
    """单面板分组柱状图，建图到导出一步完成。"""
    fig, ax = figure(figsize=figsize)
    grouped_bar(
        ax,
        categories,
        series,
        ylabel=ylabel,
        xlabel=xlabel,
        rotate=rotate,
        width=width,
        fmt=fmt,
    )
    if ref_line is not None:
        ref_hline(ax, ref_line, ref_text)
    if note:
        footnote(fig, note)
    return save(fig, path)


def quick_line(
    path: str,
    x: Sequence[float],
    series: Dict[str, Sequence[float]],
    *,
    ylabel: Optional[str] = None,
    xlabel: Optional[str] = None,
    note: Optional[str] = None,
    figsize: Optional[tuple] = None,
) -> str:
    """单面板折线图，建图到导出一步完成。"""
    fig, ax = figure(figsize=figsize)
    line_series(ax, x, series, ylabel=ylabel, xlabel=xlabel)
    if note:
        footnote(fig, note)
    return save(fig, path)