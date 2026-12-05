"""Figures and animations for the "Remove idea basins" thread.

Data comes from docs/SWARM-BASELINE-FINDINGS-2026-12-04.md (section 2).
Run: python3 make_media.py   (needs matplotlib, numpy, ffmpeg on PATH)
"""

import os
import subprocess

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from matplotlib.animation import FFMpegWriter, FuncAnimation
from matplotlib.lines import Line2D
from matplotlib.patches import FancyBboxPatch

OUT = os.path.dirname(os.path.abspath(__file__))

# ---- style -----------------------------------------------------------------
SURFACE = "#ffffff"
INK = "#191919"
INK2 = "#666666"
GRID = "#e6e6e6"
OFF = "#257de0"  # DMs off / global feed (categorical slot 1)
ON = "#f47230"  # DMs on (categorical slot 2)
IDLE = "#d9d9d9"
FAINT_OFF = "#e3eefb"
FAINT_ON = "#fde8dc"

plt.rcParams.update(
    {
        "font.family": "Helvetica Neue",
        "text.color": INK,
        "axes.labelcolor": INK2,
        "xtick.color": INK2,
        "ytick.color": INK2,
        "axes.edgecolor": GRID,
        "figure.facecolor": SURFACE,
        "axes.facecolor": SURFACE,
        "savefig.facecolor": SURFACE,
    }
)

# ---- data ------------------------------------------------------------------
# task, dms_on, score, active_s, tokens_M, posts_total, posts_global
RUNS = [
    ("CPython audit", 1, 1.000, 689, 162.55, 363, 166),
    ("CPython audit", 1, 1.000, 1169, 96.89, 249, 102),
    ("CPython audit", 0, 1.000, 606, 99.36, 322, 170),
    ("Dulwich", 1, 0.565, 3952, 62.75, 32, 2),
    ("Dulwich", 1, 0.514, 5825, 113.36, 41, 0),
    ("Dulwich", 0, 0.578, 4983, 83.57, 36, 22),
    ("Lua", 1, 0.929, 4185, 35.79, 13, 1),
    ("Lua", 1, 0.926, 3108, 25.28, 17, 2),
    ("Lua", 0, 0.951, 3035, 28.03, 21, 10),
]
TASKS = ["CPython audit", "Dulwich", "Lua"]


def split(task):
    on = [r for r in RUNS if r[0] == task and r[1]]
    off = [r for r in RUNS if r[0] == task and not r[1]][0]
    return on, off


def global_share(task):
    on, off = split(task)
    return (
        100 * sum(r[6] for r in on) / sum(r[5] for r in on),
        100 * off[6] / off[5],
        (sum(r[6] for r in on), sum(r[5] for r in on)),
        (off[6], off[5]),
    )


def swatch(fig, x, y, color, marker="s", size=14, face=None):
    fig.add_artist(Line2D([x], [y], marker=marker, markersize=size, color=color, markerfacecolor=face or color, markeredgewidth=2, linestyle="none", transform=fig.transFigure))


def title(fig, main, sub, y=0.94):
    fig.text(0.06, y, main, fontsize=30, fontweight="bold", color=INK, ha="left", va="top")
    fig.text(0.06, y - 0.075, sub, fontsize=17, color=INK2, ha="left", va="top")


def footer(fig, text):
    fig.text(0.06, 0.035, text, fontsize=12, color=INK2, ha="left", va="bottom")


SOURCE = "Source: 9 uncapped swarm runs, 3 tasks, 2 runs with DMs + 1 without per task"


# ---- shared tree geometry ---------------------------------------------------
def tree_layout(x0, x1):
    """Root planner, 3 sub-planners, 3 workers each, laid out between x0 and x1."""
    root = ((x0 + x1) / 2, 0.70)
    planners, workers = [], []
    w = (x1 - x0) / 3
    for i in range(3):
        cx = x0 + w * (i + 0.5)
        planners.append((cx, 0.50))
        for j in range(3):
            workers.append((cx + (j - 1) * w * 0.28, 0.28))
    return root, planners, workers


# ---- 1. idea-basin animation ------------------------------------------------
def anim_idea_basins():
    """Side-by-side: a discovery in a DM/team-channel swarm vs a global-feed swarm."""
    FPS, T = 30, 9.0
    fig = plt.figure(figsize=(16, 9), dpi=100)
    ax = fig.add_axes([0, 0, 1, 1])
    ax.set_xlim(0, 1)
    ax.set_ylim(0, 1)
    ax.axis("off")

    fig.text(0.5, 0.95, "One agent finds the answer. Who else learns it?", fontsize=32, ha="center", va="top", color=INK)

    panels = [(0.035, 0.485, "With DMs + team channels", ON), (0.515, 0.965, "With one global feed", OFF)]
    nodes, edges = [], []
    for pi, (x0, x1, label, col) in enumerate(panels):
        ax.add_patch(FancyBboxPatch((x0, 0.05), x1 - x0, 0.80, boxstyle="round,pad=0,rounding_size=0.015", fc="#fafafa", ec=GRID, lw=1.5))
        ax.text(x0 + 0.025, 0.815, label, fontsize=20, ha="left", va="top", color=col)
        root, planners, workers = tree_layout(x0 + 0.01, x1 - 0.01)
        root = (root[0], 0.66)
        planners = [(p[0], 0.50) for p in planners]
        workers = [(w[0], 0.33) for w in workers]
        pts = [root] + planners + workers
        nodes.append(pts)
        es = {}
        for k, p in enumerate(planners):
            (es.setdefault((0, k + 1), ax.plot([root[0], p[0]], [root[1], p[1]], color=GRID, lw=2.5, zorder=1, solid_capstyle="round")[0]))
        for i, wk in enumerate(workers):
            p = planners[i // 3]
            es[(i // 3 + 1, i + 4)] = ax.plot([p[0], wk[0]], [p[1], wk[1]], color=GRID, lw=2.5, zorder=1, solid_capstyle="round")[0]
        edges.append(es)

    # channels
    lx0, lx1 = panels[0][0] + 0.01, panels[0][1] - 0.01
    lw = (lx1 - lx0) / 3
    team_boxes = []
    for i, name in enumerate(["#team-a", "#team-b", "#team-c"]):
        cx = lx0 + lw * (i + 0.5)
        b = FancyBboxPatch((cx - 0.055, 0.20), 0.11, 0.05, boxstyle="round,pad=0,rounding_size=0.01", fc="white", ec=GRID, lw=1.5)
        ax.add_patch(b)
        team_boxes.append(b)
        ax.text(cx, 0.225, name, fontsize=13, ha="center", va="center", color=INK2)
    rx_mid = (panels[1][0] + panels[1][1]) / 2
    swarm_box = FancyBboxPatch((rx_mid - 0.09, 0.725), 0.18, 0.05, boxstyle="round,pad=0,rounding_size=0.01", fc="white", ec=GRID, lw=1.5)
    ax.add_patch(swarm_box)
    ax.text(rx_mid, 0.75, "#swarm", fontsize=15, ha="center", va="center", color=INK2)
    ax.plot([rx_mid, rx_mid], [0.725, 0.66], color=GRID, lw=2.5, zorder=1)

    sizes = [620] + [520] * 3 + [420] * 9
    scat = [ax.scatter(*zip(*pts), s=sizes, c=[IDLE] * 13, edgecolors="white", linewidths=3, zorder=3) for pts in nodes]
    rings = [ax.scatter([], [], s=[], facecolors="none", edgecolors=c, linewidths=2.5, zorder=2) for c in (ON, OFF)]
    dots = [ax.scatter([], [], s=150, c=c, edgecolors="white", linewidths=2, zorder=5) for c in (ON, OFF)]
    qmarks = [ax.text(p[0], p[1], "?", fontsize=13, ha="center", va="center", color="#9a9a9a", zorder=4, alpha=0) for p in nodes[0][1:]]
    captions = [ax.text((p[0] + p[1]) / 2, 0.115, "", fontsize=17, ha="center", va="center", color=INK) for p in panels]
    counters = [ax.text(p[1] - 0.025, 0.815, "", fontsize=20, ha="right", va="top", color=c) for p, c in zip(panels, (ON, OFF))]

    FINDER, PEER = 4, 5
    TEAM_A = {1, 6}
    team_a_pt = (lx0 + lw * 0.5, 0.25)
    swarm_pt = (rx_mid, 0.725)

    def ease(t):
        t = max(0.0, min(1.0, t))
        return t * t * (3 - 2 * t)

    def lerp(a, b, t):
        u = ease(t)
        return (a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u)

    def frame(i):
        t = i / FPS
        kl, kr = set(), set()
        dl, dr = [], []
        ring_pts, ring_sz, ring_col = [[], []], [[], []], []
        for e in list(edges[0].values()) + list(edges[1].values()):
            e.set_color(GRID)
        for b in team_boxes + [swarm_box]:
            b.set_edgecolor(GRID)

        if t >= 0.8:
            kl.add(FINDER)
            kr.add(FINDER)
        # discovery pulse
        if 0.8 <= t < 2.0:
            u = (t - 0.8) / 1.2
            for side in (0, 1):
                ring_pts[side].append(nodes[side][FINDER])
                ring_sz[side].append(420 + 2600 * u)
        # left hop 1: DM to peer + post to #team-a
        if 2.0 <= t < 3.3:
            u = (t - 2.0) / 1.2
            dl = [lerp(nodes[0][FINDER], nodes[0][PEER], u), lerp(nodes[0][FINDER], team_a_pt, u)]
        if t >= 3.2:
            kl.add(PEER)
            team_boxes[0].set_edgecolor(ON)
        # left hop 2: team-a readers
        if 3.4 <= t < 4.7:
            u = (t - 3.4) / 1.2
            dl = [lerp(team_a_pt, nodes[0][k], u) for k in TEAM_A]
        if t >= 4.6:
            kl.update(TEAM_A)
            edges[0][(1, 4)].set_color(ON)
            edges[0][(1, 5)].set_color(ON)
            edges[0][(1, 6)].set_color(ON)
        # right hop 1: post to #swarm
        if 2.0 <= t < 3.3:
            u = (t - 2.0) / 1.2
            dr = [lerp(nodes[1][FINDER], swarm_pt, u)]
        if t >= 3.2:
            swarm_box.set_edgecolor(OFF)
        # right hop 2: everyone reads #swarm
        if 3.4 <= t < 4.7:
            u = (t - 3.4) / 1.2
            dr = [lerp(swarm_pt, nodes[1][k], u) for k in range(13) if k != FINDER]
        if t >= 4.6:
            kr.update(range(13))
            for e in edges[1].values():
                e.set_color("#b9d4f5")

        scat[0].set_facecolors([ON if k in kl else IDLE for k in range(13)])
        scat[1].set_facecolors([OFF if k in kr else IDLE for k in range(13)])
        for side, d in ((0, dl), (1, dr)):
            dots[side].set_offsets(np.array(d) if d else np.empty((0, 2)))
            rings[side].set_offsets(np.array(ring_pts[side]) if ring_pts[side] else np.empty((0, 2)))
            rings[side].set_sizes(ring_sz[side])
            if ring_pts[side]:
                rings[side].set_alpha(max(0.0, 1 - (t - 0.8) / 1.2))
        dark = t >= 5.0
        for k, q in enumerate(qmarks, start=1):
            q.set_alpha(1.0 if dark and k not in kl else 0.0)

        if t < 0.8:
            cl = cr = ""
        elif t < 2.0:
            cl = cr = "A worker finds a key interface"
        elif t < 3.4:
            cl, cr = "It DMs one teammate and posts to #team-a", "It posts once to #swarm"
        elif t < 5.0:
            cl, cr = "Its own team reads it", "Every agent reads it"
        else:
            cl, cr = "The other 9 agents never see it", "Nobody re-derives it"
        captions[0].set_text(cl)
        captions[1].set_text(cr)
        if t >= 0.8:
            counters[0].set_text(f"{len(kl)} of 13 know")
            counters[1].set_text(f"{len(kr)} of 13 know")
        else:
            counters[0].set_text("")
            counters[1].set_text("")
        return []

    n_frames = int(FPS * T)
    anim = FuncAnimation(fig, frame, frames=n_frames, interval=1000 / FPS)
    mp4 = os.path.join(OUT, "thread_01_idea_basins.mp4")
    anim.save(mp4, writer=FFMpegWriter(fps=FPS, codec="libx264", extra_args=["-pix_fmt", "yuv420p", "-crf", "20"]))
    frame(n_frames - 1)
    fig.savefig(os.path.join(OUT, "thread_01_idea_basins_final.png"), dpi=100)
    plt.close(fig)
    to_gif(mp4)


# ---- 2. board setup diagram -------------------------------------------------
def fig_board_setup():
    fig = plt.figure(figsize=(16, 9), dpi=100)
    ax = fig.add_axes([0, 0, 1, 1])
    ax.set_xlim(0, 1)
    ax.set_ylim(0, 1)
    ax.axis("off")
    title(fig, "How our swarm coordinates", "A Reddit-style board, served to every agent as MCP tools")

    def box(x, y, w, h, fc="white", ec=GRID, lw=1.5):
        ax.add_patch(FancyBboxPatch((x, y), w, h, boxstyle="round,pad=0,rounding_size=0.012", fc=fc, ec=ec, lw=lw))

    # board column (left)
    box(0.06, 0.12, 0.50, 0.64, fc="#fafafa")
    ax.text(0.08, 0.735, "The board", fontsize=20, fontweight="bold", va="top")
    box(0.08, 0.55, 0.46, 0.12, fc=FAINT_OFF, ec=OFF, lw=2)
    ax.text(0.10, 0.635, "#swarm", fontsize=19, fontweight="bold", color=INK, va="top")
    ax.text(0.10, 0.592, "One global channel. Every agent can read it.", fontsize=14, color=INK2, va="top")
    for i, n in enumerate(["#team-a", "#team-b", "#team-c"]):
        x = 0.08 + i * 0.157
        box(x, 0.38, 0.145, 0.11)
        ax.text(x + 0.0725, 0.455, n, fontsize=15, fontweight="bold", ha="center", va="top")
        ax.text(x + 0.0725, 0.415, "one per subtree", fontsize=11.5, color=INK2, ha="center", va="top")
    ax.annotate("", xy=(0.31, 0.55), xytext=(0.31, 0.49), arrowprops=dict(arrowstyle="-|>", color=INK2, lw=1.5))
    ax.text(0.32, 0.52, "crosspost up", fontsize=12, color=INK2, va="center")
    box(0.08, 0.20, 0.46, 0.12, fc=FAINT_ON, ec=ON, lw=2)
    ax.text(0.10, 0.285, "DMs  (optional)", fontsize=17, fontweight="bold", va="top")
    ax.text(0.10, 0.243, "1:1 private messages. The variable we turned off.", fontsize=14, color=INK2, va="top")
    ax.text(0.08, 0.15, "Workers post to their team channel by default. New posts ride along\non each agent's next tool result.", fontsize=12.5, color=INK2, va="center")

    # tools column (right)
    box(0.60, 0.12, 0.34, 0.64)
    ax.text(0.62, 0.735, "Tools", fontsize=20, fontweight="bold", va="top")
    groups = [
        ("Every agent", ["board_post", "board_search · board_visit", "board_wait · board_react", "board_edit · swarm_users"], INK),
        ("With DMs on", ["dm_send · dm_inbox"], ON),
        ("Planners", ["spawn_agents", "await_agents", "steer_or_cancel_agent"], INK),
    ]
    y = 0.665
    for head, items, col in groups:
        ax.text(0.62, y, head, fontsize=15, fontweight="bold", color=col if col != INK else INK, va="top")
        y -= 0.045
        for it in items:
            ax.text(0.635, y, it, fontsize=14, family="Menlo", color=INK2, va="top")
            y -= 0.037
        y -= 0.025
    footer(fig, "Trees grow on their own: 1 root planner spawns sub-planners and workers until the swarm fits the task.")
    fig.savefig(os.path.join(OUT, "thread_02_board_setup.png"), dpi=100)
    plt.close(fig)


# ---- 3. global share (static + animated) -----------------------------------
def draw_share(ax, fig, progress=1.0):
    ax.clear()
    ax.set_xlim(0, 100)
    ax.set_ylim(-0.6, 2.6)
    ax.invert_yaxis()
    for s in ["top", "right", "left"]:
        ax.spines[s].set_visible(False)
    ax.spines["bottom"].set_color(GRID)
    ax.set_yticks(range(3))
    ax.set_yticklabels(TASKS, fontsize=18, color=INK)
    ax.tick_params(axis="y", length=0, pad=14)
    ax.set_xticks([0, 25, 50, 75, 100])
    ax.set_xticklabels(["0%", "25%", "50%", "75%", "100%"], fontsize=13)
    ax.xaxis.grid(True, color=GRID, lw=1)
    ax.set_axisbelow(True)
    h = 0.32
    for i, t in enumerate(TASKS):
        on, off, (gon, non), (goff, noff) = global_share(t)
        p = min(1.0, progress)
        for val, col, dy, cnt in [(on, ON, -h / 2 - 0.02, f"{gon} of {non}"), (off, OFF, h / 2 + 0.02, f"{goff} of {noff}")]:
            v = val * p
            ax.barh(i + dy, max(v, 0.4), height=h, color=col, edgecolor="white", linewidth=0)
            ax.text(v + 1.2, i + dy, f"{v:.0f}%", fontsize=16, fontweight="bold", va="center", color=INK)
            if p >= 1.0:
                ax.text(v + 7.5, i + dy, f"({cnt} posts)", fontsize=12.5, va="center", color=INK2)


def share_frame_setup():
    fig = plt.figure(figsize=(16, 9), dpi=100)
    title(fig, "With DMs off, knowledge reaches #swarm", "Share of all board posts that went to the global channel")
    ax = fig.add_axes([0.2, 0.17, 0.74, 0.6])
    swatch(fig, 0.205, 0.80, ON)
    fig.text(0.218, 0.80, "DMs on (2 runs pooled)", fontsize=15, va="center", color=INK)
    swatch(fig, 0.405, 0.80, OFF)
    fig.text(0.418, 0.80, "DMs off", fontsize=15, va="center", color=INK)
    footer(fig, SOURCE)
    return fig, ax


def fig_global_share():
    fig, ax = share_frame_setup()
    draw_share(ax, fig, 1.0)
    fig.savefig(os.path.join(OUT, "thread_03_global_share.png"), dpi=100)
    plt.close(fig)

    fig, ax = share_frame_setup()
    FPS, T = 30, 6.0
    grow = 2.2

    def frame(i):
        t = i / FPS
        u = max(0.0, min(1.0, (t - 0.4) / grow))
        u = 1 - (1 - u) ** 3
        draw_share(ax, fig, u if u < 1 else 1.0)
        return []

    anim = FuncAnimation(fig, frame, frames=int(FPS * T), interval=1000 / FPS)
    mp4 = os.path.join(OUT, "thread_03_global_share.mp4")
    anim.save(mp4, writer=FFMpegWriter(fps=FPS, codec="libx264", extra_args=["-pix_fmt", "yuv420p", "-crf", "20"]))
    plt.close(fig)
    to_gif(mp4)


# ---- 4. results grid ---------------------------------------------------------
def fig_results_grid():
    fig = plt.figure(figsize=(16, 9), dpi=100)
    ax = fig.add_axes([0, 0, 1, 1])
    ax.set_xlim(0, 1)
    ax.set_ylim(0, 1)
    ax.axis("off")
    title(fig, "DMs off vs. the average DM-on run", "Change for each task. Blue = better, gray = about the same, orange = worse.")

    cols = [("Success rate", 2, True, lambda v: f"{v:.3f}"), ("Wall-clock time", 3, False, lambda v: f"{v/60:.0f} min"), ("Total tokens", 4, False, lambda v: f"{v:.0f}M")]
    x0, cw, rh = 0.25, 0.235, 0.17
    ytop = 0.72
    for j, (name, _, _, _) in enumerate(cols):
        ax.text(x0 + cw * j + cw / 2, ytop + 0.035, name, fontsize=18, fontweight="bold", ha="center", va="center")
    for i, t in enumerate(TASKS):
        y = ytop - rh * (i + 1)
        ax.text(0.06, y + rh / 2, t, fontsize=19, fontweight="bold", va="center")
        on, off = split(t)
        for j, (name, k, higher_better, fmt) in enumerate(cols):
            avg = np.mean([r[k] for r in on])
            d = (off[k] - avg) / avg * 100
            better = d > 0 if higher_better else d < 0
            same = abs(d) < 2
            fc = "#f2f2f2" if same else (FAINT_OFF if better else FAINT_ON)
            ec = GRID if same else (OFF if better else ON)
            cx = x0 + cw * j
            ax.add_patch(FancyBboxPatch((cx + 0.008, y + 0.012), cw - 0.016, rh - 0.024, boxstyle="round,pad=0,rounding_size=0.012", fc=fc, ec=ec, lw=1.5))
            if abs(d) < 0.05:
                big = "tied"
            else:
                big = f"{d:+.0f}%".replace("-", "\u2212")
            ax.text(cx + cw / 2, y + rh * 0.60, big, fontsize=28, fontweight="bold", ha="center", va="center", color=INK)
            ax.text(cx + cw / 2, y + rh * 0.27, f"{fmt(off[k])} vs {fmt(avg)}", fontsize=13.5, ha="center", va="center", color=INK2)
    footer(fig, SOURCE + ". Values: DMs off vs DM-on average.")
    fig.savefig(os.path.join(OUT, "thread_04_results_grid.png"), dpi=100)
    plt.close(fig)


# ---- 5. correlation scatter with r explainer --------------------------------
def zscore_within(idx):
    vals = np.array([r[idx] for r in RUNS], float)
    out = np.zeros(len(RUNS))
    for t in TASKS:
        ii = [i for i, r in enumerate(RUNS) if r[0] == t]
        v = vals[ii]
        s = v.std()
        out[ii] = (v - v.mean()) / s if s > 0 else 0.0
    return out


def fig_correlation():
    zg = zscore_within(6)
    zs = zscore_within(2)
    r = np.corrcoef(zg, zs)[0, 1]

    fig = plt.figure(figsize=(16, 9), dpi=100)
    title(fig, f"More global posting, higher scores (r = {r:+.2f})", "Each dot is one run, compared only with the other runs on the same task")
    ax = fig.add_axes([0.08, 0.15, 0.52, 0.6])
    for s in ["top", "right"]:
        ax.spines[s].set_visible(False)
    ax.grid(True, color=GRID, lw=1)
    ax.set_axisbelow(True)
    ax.axhline(0, color="#cccccc", lw=1)
    ax.axvline(0, color="#cccccc", lw=1)
    m, b = np.polyfit(zg, zs, 1)
    xs = np.linspace(-1.7, 1.7, 10)
    ax.plot(xs, m * xs + b, color=INK2, lw=2, ls=(0, (5, 4)), zorder=2)
    markers = {"CPython audit": "o", "Dulwich": "s", "Lua": "^"}
    for i, run in enumerate(RUNS):
        ax.scatter(zg[i], zs[i], s=230, marker=markers[run[0]], c=ON if run[1] else OFF, edgecolors="white", linewidths=2, zorder=3)
    ax.set_xlim(-1.8, 1.8)
    ax.set_ylim(-1.7, 1.7)
    ax.set_xlabel("Global posts, relative to other runs on the same task", fontsize=14, labelpad=10)
    ax.set_ylabel("Score, relative to other runs on the same task", fontsize=14, labelpad=10)
    ax.tick_params(labelsize=11)
    ax.text(-1.75, 0.1, "all 3 CPython runs scored 1.000", fontsize=11.5, color=INK2)

    # legend
    lx, ly = 0.08, 0.80
    swatch(fig, lx + 0.005, ly, ON, "o")
    fig.text(lx + 0.018, ly, "DMs on", fontsize=14, va="center")
    swatch(fig, lx + 0.095, ly, OFF, "o")
    fig.text(lx + 0.108, ly, "DMs off", fontsize=14, va="center")
    for k, (mk, nm) in enumerate([("o", "CPython"), ("s", "Dulwich"), ("^", "Lua")]):
        swatch(fig, lx + 0.205 + k * 0.095, ly, INK2, mk, 11, face="white")
        fig.text(lx + 0.218 + k * 0.095, ly, nm, fontsize=14, va="center", color=INK2)

    # explainer panel
    ex = fig.add_axes([0.66, 0.15, 0.30, 0.6])
    ex.axis("off")
    ex.add_patch(FancyBboxPatch((0, 0), 1, 1, boxstyle="round,pad=0,rounding_size=0.03", fc="#fafafa", ec=GRID, lw=1.5, transform=ex.transAxes))
    ex.text(0.07, 0.92, "What is r?", fontsize=20, fontweight="bold", va="top", transform=ex.transAxes)
    ex.text(0.07, 0.82, "The correlation coefficient. It runs\nfrom −1 to +1 and measures how\nclosely two numbers move together.", fontsize=14, color=INK2, va="top", transform=ex.transAxes, linespacing=1.5)
    rows = [("+1", "always rise together"), (" 0", "no link"), ("−1", "one falls as the\nother rises")]
    y = 0.56
    for k, (val, desc) in enumerate(rows):
        ex.text(0.07, y, val, fontsize=20, va="top", transform=ex.transAxes)
        ex.text(0.25, y - 0.005, desc, fontsize=14, color=INK2, va="top", transform=ex.transAxes, linespacing=1.4)
        y -= 0.13
    ex.text(0.07, 0.16, f"Here r = {r:+.2f}: a strong link\nacross only 9 runs.", fontsize=14, va="top", transform=ex.transAxes, linespacing=1.4, color=INK)

    footer(fig, SOURCE + ". Values are z-scores within each task.")
    fig.savefig(os.path.join(OUT, "thread_05_correlation.png"), dpi=100)
    plt.close(fig)


# ---- gif helper --------------------------------------------------------------
def to_gif(mp4):
    gif = mp4[:-4] + ".gif"
    pal = mp4[:-4] + "_palette.png"
    vf = "fps=15,scale=960:-1:flags=lanczos"
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", mp4, "-vf", vf + ",palettegen=stats_mode=diff", pal], check=True)
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", mp4, "-i", pal, "-lavfi", vf + "[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=5", gif], check=True)
    os.remove(pal)


if __name__ == "__main__":
    fig_board_setup()
    fig_results_grid()
    fig_global_share()
    anim_idea_basins()
    print("done:", sorted(f for f in os.listdir(OUT) if f.startswith("thread_")))
