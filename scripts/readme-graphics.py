# Writes the README's three graphics as plain SVG (no fonts or images loaded, so GitHub can show them).
import sys, html
out = sys.argv[1]
BG, PANEL, LINE, LINE2 = '#0f0f11', '#16161a', '#242428', '#3a3a40'
FG, DIM, FAINT, HEAD = '#c6c6cc', '#8f8f97', '#66666d', '#f0f0f4'
AMBER, RED, GREEN, CYAN = '#d2a553', '#e26d64', '#5fbf8a', '#5cb8c4'
MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, Liberation Mono, monospace'
SANS = '-apple-system, BlinkMacSystemFont, Segoe UI, Helvetica, Arial, sans-serif'
e = html.escape

def t(x, y, s, size=15, fill=FG, font=MONO, weight=400, anchor='start', extra=''):
    return f'<text x="{x}" y="{y}" font-family="{font}" font-size="{size}" font-weight="{weight}" fill="{fill}" text-anchor="{anchor}" {extra}>{s}</text>'

def frame(w, h, body, title, desc):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}" role="img" aria-labelledby="t d">'
            f'<title id="t">{e(title)}</title><desc id="d">{e(desc)}</desc>'
            f'<rect width="{w}" height="{h}" rx="14" fill="{BG}"/><rect x="0.5" y="0.5" width="{w-1}" height="{h-1}" rx="14" fill="none" stroke="{LINE}"/>'
            + body + '</svg>\n')

# ---------------------------------------------------------------- 1. the gate
def gate():
    W, H = 1200, 580
    b = [t(40, 52, 'THE GATE', 13, AMBER, weight=700, extra='letter-spacing="2"'),
         t(1160, 52, 'every commit an agent finishes · no model decides', 13, DIM, anchor='end')]
    nodes = [('agent', 'worker-hooks', 'in its own git worktree', None),
             ('your rules', None, 'a script reads the commit', 'rules'),
             ('the check', 'pnpm test webhooks', "the ticket's own command", None),
             ('lands', 'tandem/refunds', 'one commit per ticket', None)]
    nw, nh, gap, x0, y0 = 236, 118, 62, 40, 84
    cx = []
    for i, (title, main, sub, kind) in enumerate(nodes):
        x = x0 + i * (nw + gap); cx.append(x + nw / 2)
        stroke = GREEN if i == 3 else LINE2
        b.append(f'<rect x="{x}" y="{y0}" width="{nw}" height="{nh}" rx="10" fill="{PANEL}" stroke="{stroke}"/>')
        b.append(f'<circle cx="{x+22}" cy="{y0+27}" r="5" fill="{GREEN if i == 3 else AMBER}"/>')
        b.append(t(x + 36, y0 + 32, e(title), 13, DIM, extra='letter-spacing="1"'))
        if kind == 'rules':
            b.append(f'<text x="{x+22}" y="{y0+68}" font-family="{MONO}" font-size="17" font-weight="700">'
                     f'<tspan fill="{RED}">deny</tspan><tspan fill="{AMBER}" dx="12">ask</tspan><tspan fill="{GREEN}" dx="12">allow</tspan></text>')
        else:
            b.append(t(x + 22, y0 + 68, e(main), 17, HEAD, weight=600))
        b.append(t(x + 22, y0 + 94, e(sub), 13, DIM))
        if i < 3:
            ax = x + nw
            b.append(f'<path d="M{ax+8} {y0+nh/2} H{ax+gap-12}" stroke="{LINE2}" stroke-width="2" fill="none"/>'
                     f'<path d="M{ax+gap-18} {y0+nh/2-6} l8 6 l-8 6" stroke="{LINE2}" stroke-width="2" fill="none"/>')
    # the way back
    by = y0 + nh
    for i, drop in ((1, 44), (2, 64)):
        b.append(f'<path d="M{cx[i]} {by+6} V{by+drop} H{cx[0]+ (14 if i == 2 else -14)} V{by+12}" stroke="{RED}" stroke-width="1.6" fill="none" stroke-dasharray="5 5"/>')
    for dx in (-14, 14):
        b.append(f'<path d="M{cx[0]+dx-6} {by+18} l6 -8 l6 8" stroke="{RED}" stroke-width="1.6" fill="none"/>')
    b.append(t(cx[2] + 18, by + 50, 'refused: back to the worktree', 13, RED))
    # what Tandem said, three attempts
    ly = 300
    b.append(f'<rect x="40" y="{ly}" width="1120" height="236" rx="10" fill="{PANEL}" stroke="{LINE}"/>')
    b.append(t(62, ly + 34, 'TDM-13', 13, AMBER, weight=700))
    b.append(t(124, ly + 34, 'Refund webhook marks the order', 13, FG))
    b.append(t(1138, ly + 34, 'one ticket, three attempts', 13, FAINT, anchor='end'))
    b.append(f'<path d="M40 {ly+50} H1160" stroke="{LINE}"/>')
    rows = [('1', RED, 'deny  "No second database. Everything goes in the SQLite store."  The commit adds pg.', 'refused'),
            ('2', RED, 'pnpm test webhooks exited 1. The check failed on the tree that would land.', 'refused'),
            ('3', GREEN, 'Landed 7b21d4c on tandem/refunds (3 file(s), +84 -6; check `pnpm test webhooks` passed).', 'landed')]
    for k, (n, col, line, verdict) in enumerate(rows):
        y = ly + 88 + k * 44
        b.append(t(62, y, n, 14, FAINT))
        b.append(t(84, y, '›', 14, col, weight=700))
        b.append(t(104, y, e(line), 14, col if k == 2 else FG))
        b.append(t(1138, y, verdict, 13, col, anchor='end', weight=700))
    b.append(f'<path d="M40 {ly+192} H1160" stroke="{LINE}"/>')
    b.append(t(62, ly + 220, 'The last line is the proof, written by Tandem and not by the agent.', 13, DIM, font=SANS))
    return frame(W, H, ''.join(b), 'The gate',
        "A commit's path. An agent completes a ticket from its own git worktree. A script reads your rules over the commit: a deny rule refuses it and sends it back, an ask rule parks it with a question for you. If no rule is broken, the ticket's check command runs on the exact commit that would land; if it fails, the commit is refused and goes back. If it passes, it lands as one commit on the epic's branch, and Tandem records the commit, its size, the command and its result.")

# ---------------------------------------------------------------- 2. the loop
def loop():
    W, H = 1200, 352
    steps = [('Set the rules once', ['Suggested from what the', 'repo already uses.'], AMBER),
             ('Understand the build fast', ['A state machine shows how it', 'will behave, at a glance.', 'Work starts without you.'], CYAN),
             ('A rule trips', ['That one ticket waits on you.', 'The rest keep going.'], RED),
             ('Answer once', ['Your answer becomes a rule,', 'and the ticket lands.'], GREEN)]
    b = [t(40, 52, 'HOW A FLEET RUNS', 13, AMBER, weight=700, extra='letter-spacing="2"')]
    cw, ch, gap, x0, y0 = 250, 172, 40, 40, 80
    cx = []
    for i, (title, body, col) in enumerate(steps):
        x = x0 + i * (cw + gap); cx.append(x + cw / 2)
        b.append(f'<rect x="{x}" y="{y0}" width="{cw}" height="{ch}" rx="10" fill="{PANEL}" stroke="{LINE2}"/>')
        b.append(f'<rect x="{x}" y="{y0}" width="4" height="{ch}" rx="2" fill="{col}"/>')
        b.append(t(x + 24, y0 + 36, str(i + 1), 13, col, weight=700))
        b.append(t(x + 24, y0 + 68, e(title), 17, HEAD, font=SANS, weight=650))
        for j, line in enumerate(body):
            b.append(t(x + 24, y0 + 98 + j * 22, e(line), 14, DIM, font=SANS))
        if i < 3:
            ax = x + cw
            b.append(f'<path d="M{ax+6} {y0+ch/2} H{ax+gap-10}" stroke="{LINE2}" stroke-width="2" fill="none"/>'
                     f'<path d="M{ax+gap-16} {y0+ch/2-6} l8 6 l-8 6" stroke="{LINE2}" stroke-width="2" fill="none"/>')
    by = y0 + ch
    b.append(f'<path d="M{cx[3]} {by+6} V{by+44} H{cx[0]} V{by+12}" stroke="{GREEN}" stroke-width="1.6" fill="none" stroke-dasharray="5 5"/>')
    b.append(f'<path d="M{cx[0]-6} {by+18} l6 -8 l6 8" stroke="{GREEN}" stroke-width="1.6" fill="none"/>')
    b.append(f'<rect x="{(cx[0]+cx[3])/2-190}" y="{by+31}" width="380" height="26" fill="{BG}"/>')
    b.append(t((cx[0] + cx[3]) / 2, by + 49, 'the answer is saved as a rule, so it is asked once', 13, GREEN, anchor='middle'))
    return frame(W, H, ''.join(b), 'How a fleet runs',
        'Four steps. One: set the rules once, suggested from what the repo already uses. Two: understand the build fast: a state machine shows how it will behave, at a glance, and work starts without you. Three: a rule trips, so that one ticket waits on you while the rest keep going. Four: answer once; your answer becomes a rule and the ticket lands. The answer is saved as a rule, so it is asked once.')

# ---------------------------------------------------------------- 3. how often it asks
def asks():
    W, H = 1200, 452
    COMMITS, ASKED, COLS, PITCH, SIZE = 634, 23, 40, 19, 12
    seed = [23]
    def rnd():   # mulberry32, the same fixed seed every build: which dots are lit is arbitrary
        seed[0] = (seed[0] + 0x6D2B79F5) & 0xFFFFFFFF
        x = seed[0]
        x = ((x ^ (x >> 15)) * (1 | x)) & 0xFFFFFFFF
        x = (x + (((x ^ (x >> 7)) * (61 | x)) & 0xFFFFFFFF)) & 0xFFFFFFFF ^ x
        return ((x ^ (x >> 14)) & 0xFFFFFFFF) / 4294967296
    lit = set()
    while len(lit) < ASKED: lit.add(int(rnd() * COMMITS))
    b = [t(40, 52, 'HOW OFTEN IT ASKS', 13, AMBER, weight=700, extra='letter-spacing="2"')]
    b.append(t(40, 150, '634', 84, HEAD, font=SANS, weight=750, extra='letter-spacing="-2"'))
    b.append(t(42, 180, 'commits checked', 16, DIM, font=SANS))
    b.append(t(40, 276, '23', 84, AMBER, font=SANS, weight=750, extra='letter-spacing="-2"'))
    b.append(t(42, 306, 'commits it asked on', 16, DIM, font=SANS))
    b.append(t(40, 366, 'about 1 in 28', 30, HEAD, font=SANS, weight=700))
    gx, gy = 400, 84
    for i in range(COMMITS):
        x, y = gx + (i % COLS) * PITCH, gy + (i // COLS) * PITCH
        if i in lit:
            b.append(f'<rect x="{x-2}" y="{y-2}" width="{SIZE+4}" height="{SIZE+4}" rx="4" fill="{AMBER}"/>')
        else:
            b.append(f'<rect x="{x}" y="{y}" width="{SIZE}" height="{SIZE}" rx="3" fill="{LINE2}"/>')
    b.append(t(gx, 426, "The three built-in detectors, replayed over the history of two repos. Which dots are lit is illustrative.", 13, FAINT, font=SANS))
    return frame(W, H, ''.join(b), 'How often it asks',
        'A grid of 634 dots, one per commit, with 23 lit. The three built-in detectors, replayed over 634 commits from two repos, asked on 23: about one in 28.')

for name, fn in (('gate', gate), ('loop', loop), ('asks', asks)):
    open(f'{out}/{name}.svg', 'w').write(fn())
    print('wrote', name)
