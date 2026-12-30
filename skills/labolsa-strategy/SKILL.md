---
name: labolsa-strategy
description: >-
  La Bolsa strategy playbook covering all-in compounding, card-to-price
  multipliers, 68-card counting, inter-turn offense/defense, crash traps, and
  endgame principles. Loaded as an always-on prompt section for the player.
---

# La Bolsa Strategy & Theoretical Reference (`lb-1`)

Consolidated tactical playbook and game-theoretic reference for 2–6 player La Bolsa. Assumes the standard **`splits: true, purchaseLimit: false`** ruleset unless noted otherwise.

---

## 1. All-In Compounding & Rotation

When `purchaseLimit: false`, pre-trade has **zero fees, zero slippage, and no share cap**:
- **Capital persists; holdings are ephemeral.** You can liquidate 100% of your portfolio and rotate into whichever stock your card pumps every turn.
- **Compounding favors 100% all-in pre-trades.** Each turn multiplies bankroll ($W_{t+1} \approx W_t \cdot m_t$). Leaving idle cash or parked shares before playing a pump dilutes $m_t$ and destroys exponential final wealth.
- **Never time out with uninvested cash.** Missing even one turn with dividend cash in hand forfeits compounding for the rest of the match. In async rooms, arm a `timeout_only` pre-queue whenever clock pressure exists.
- **`purchaseLimit: true` adjustment:** A 10-share/turn buy cap bottlenecks cheap-stock sniping (buying 10 shares at `$200–$400` only deploys `$2,000–$4,000`). Under a 10-share cap, **protect existing `15+` share stacks across splits**—never liquidate a large share stack just to buy 10 shares of another stock and strand `$20k–$60k` in idle cash across future turns! Sell only enough shares to fund your 10-share buy unless the old stock is in crash danger or clearly dying.

---

## 2. Card-to-Price Matching (`splits: true`)

Displayed prices floor to multiples of `$100` in `[100, 2500]`. Crossing `$2,500` pays `raw - 2500` per share in cash; with `splits: true`, shares also split **2-for-1** and reset to `$1,300` (`2 × 1300 = 2600`, adding a free **`+$100`/pre-split share bonus** above `$2,500`).

| Entry Price ($P$) | `×2` (Kinds B, C) | `+1000` (Kind A) | `+600` (Kinds D, E) | Best Card Class |
| ---: | ---: | ---: | ---: | :--- |
| **$100** | 2.00× | **11.00×** | **7.00×** | Flat (`+1000` / `+600`) |
| **$200** | 2.00× | **6.00×** | **4.00×** | Flat (`+1000` / `+600`) |
| **$300** | 2.00× | **4.33×** | **3.00×** | Flat (`+1000` / `+600`) |
| **$400** | 2.00× | **3.50×** | **2.50×** | Flat (`+1000` / `+600`) |
| **$500** | 2.00× | **3.00×** | **2.20×** | Flat (`+1000` / `+600`) |
| **$600** | 2.00× | **2.67×** | 2.00× | `+1000` (tie: `×2` / `+600`) |
| **$800** | 2.00× | **2.25×** | 1.75× | `+1000` > `×2` |
| **$1,000** | **2.00×** | **2.00×** | 1.60× | `×2` / `+1000` |
| **$1,300** *(split on ×2)* | **2.08×** | 1.77× | 1.46× | `×2` |
| **$1,600** *(split on +1000)* | **2.06×** | 1.69× | 1.38× | `×2` |
| **$2,000** *(split on all)* | **2.05×** | 1.55× | 1.35× | `×2` |
| **$2,500** *(split on all)* | **2.04×** | 1.44× | 1.28× | `×2` |

### Sequencing & Option-Value Rules (Anti-1-Ply Greed)
- **Burn `+600` (`D`/`E`) early; save `×2` (`B`/`C`) for Turns 7–10:** On Turns 1–4 when prices are `$600–$1,100` and bankrolls are small, **do NOT burn `×2` (`B`/`C`) cards just because 1-ply `simulate_turn` shows a slightly higher immediate net worth than `+600`!** Prices inflate to `$1,400–$2,400` in the late game, where `+600` decays to `1.28×–1.40×` while `×2` jumps to **`2.04×–2.08×`** with untouchable split dividends and game-winning `÷2` hits. Arriving at Turns 8–10 with only `+600` cards loses late-game shootouts—preserve at least 1–2 `×2` cards for Turns 7–10!
- **Never burn `×2` below `$800` when you hold flat pumps:** Below `$600`, `+600` strictly beats `×2`; below `$1,000`, `+1000` strictly beats `×2`. Spend `+600`/`+1000` on dips and save `×2` for `$1,000–$2,500` splits.
- **When holding both `+1000` (`A`) and `+600` (`D`) for the same stock late-midgame:** Spend `+1000` at the **cheaper** entry price (`$700–$800`) and save targeted `-300` (`D`) snipers for Turns 9–10 (`+1000` decays faster as price rises).
- **Watch cash remainder ($W \bmod P$):** Early game, buying a `$2,100` stock with `$3,000` leaves `$900` idle (30% uninvested). Cheaper entry prices deploy more of your bankroll.
- **Preserve flexible snipers (`C`, `E`):** Kinds **C** (`any ×2 / named ÷2`) and **E** (`any +600 / named -500`) can pump *any* other stock. When EV is similar, spend dedicated cards (**B** or **D**) first to keep flexible option value for sudden dips.

---

## 3. Card Counting (68-Card Deck)

The 68-card deck contains **17 cards per company**:
- **3× Kind A:** Named `+1000`, other 3 companies `-100`
- **3× Kind B:** Named `×2`, target `÷2`
- **3× Kind C:** Target `×2`, named `÷2`
- **4× Kind D:** Named `+600`, target `-300`
- **4× Kind E:** Target `+600`, named `-500`

Use `get_room_events` to track played cards (staying strictly within public `PlayerView` events):
- Identify stocks whose direct pumps (`A`, `B`, `D`) are exhausted (forcing holders to rely on other companies' `C`/`E` cards).
- Identify stocks with multiple `÷2` or `-500` killers still live—avoid parking exposed in them, and save your pump for *after* opponents dump them cheap.

---

## 4. Inter-Turn Exposure, Offense & Defense

You are locked into your ending position for **$N - 1$ opponent turns** (and every company modified by your played card is locked during post-trade).

### Offense (Shrinking Leaders)
- Because opponents rotate freely on their turn, **between turns is the only window to permanently shrink a leader's bankroll**.
- Score the negative leg (`÷2`, `-500`, `-300`) by **opponent dollar damage** (`opponent_shares × price_drop`), prioritizing the wealth leader or direct rank rival—without sacrificing your own compounding unless it is late game.
- **Odd-hundred halving bonus:** `÷2` floors to the lower `$100` (`2100 / 2 -> 1000`, `900 / 2 -> 400`), dealing an extra `$50`/share of damage on odd-hundred prices.
- **Order-of-operations (`-300` after `÷2`):** Hitting `-300` *after* someone halves a stock (`floor(P / 2) - 300`) deals up to **`$200`/share more total damage** than hitting `-300` *before* `÷2` (`floor((P - 300) / 2)`).
- **Never subsidize a leader's bigger stack:** Check every rival's share count in the stock you plan to pump! If a rival holds substantially more shares than you—especially under `purchaseLimit: true`, where you cannot out-buy their stack—pumping or splitting that stock hands them 2–3× more dollars and dividends than you earn. Pivot to a different stock or target their stack with `÷2` / `-500` / `-300` instead.

### Defense, Diversification & Post-Trade Discipline
Diversifying hurts while chasing, but is justified in **four situations**:
1. **Defending a large #1 lead late game:** Split across 2 stocks (or keep cash) so a single `÷2` or `-300`/`-500` cannot wipe out your lead.
2. **Crash insurance:** Keep `$200/share` cash when exposed to a crash (or at minimum `$100` cash to avoid instant elimination).
3. **Endgame deck-odds hedging (halver-dodging / split-hunting):** On Turn 9 when your pump stock faces heavy fixed `C` (`÷2`) odds, splitting ~50/50 with cash or a high-split-probability stock can beat 100% all-in (see Section 6).
4. **`purchaseLimit: true` rooms:** Forced gradual rotation across turns.

**Post-trade dividend cash** (2 unlocked stocks after Kinds B–E; 0 after Kind A):
- **Buy an unlocked stock** when it is cheap (`$800–$1,500`) and an upcoming player is heavily loaded in it (surf their pump), or to front-run your next turn's card.
- **Anti-correlated `C`-card hedge:** When your main holding faces live `C` cards (`your_stock ÷2 / any ×2`), deploying dividend cash into the **cheapest unlocked stock** acts as a natural anti-correlated hedge—an attacker halving your stock is very likely to aim their `×2` leg at the cheapest stock. Weigh this carefully against `-500` crash-wipeout odds if that cheap stock is at `≤ $500`.
- **Stay in cash** when unlocked stocks are expensive (`$2,000–$2,500`), obvious `÷2` bullseyes, or `≤ $500` with live `-500` crash cards—cash stays 100% immune and buys more shares after a drop.
- **Avoid painting a bullseye:** Sitting as the main holder of a `$2,000+` stock invites `÷2` attacks from everyone behind you.

---

## 5. Crash Danger Zones, Splits & Elimination Traps

A crash triggers whenever `raw < 100` (`100 ÷ 2 = 50`, `≤ 300 - 300`, `≤ 500 - 500`):
- **Danger zones at `$0` cash:**
  - **`$100`:** Vulnerable to `÷2`, `-300`, `-500`, and even Kind A's `-100`.
  - **`$200–$300`:** Vulnerable to `-300` and `-500`.
  - **`$400–$500`:** Vulnerable to `-500`.
- **Offensive wipeouts:** Hitting an all-in low-cash opponent sitting at `≤ $500` with `-500` (or `≤ $300` with `-300`) forces them to surrender **100% of their shares** in that company—and eliminates them immediately if they have `$0` cash.
- **Q4 ordering:** Dividends from `raw > 2500` credit cash *before* crash charges on the same card are evaluated.
- **`splits: true` post-split leverage:** Crossing `$2,500` resets the stock to `$1,300` (ending consecutive `$2,500` dividend farming) and doubles share counts. At `$1,300` with 2× shares, additive moves hit harder both ways (`+600` = `+46%`, `+1000` = `+77%`, `-500` = `-38.5%` and closer to crash territory).

---

## 6. Endgame Principles

- **Final-card rule:** Playing your last card skips post-trade—your final pre-trade + card play is your last market action.
- **Pivot to relative wealth:** In the final 1–2 rounds, opponents have little or no time to recover from a `÷2` or `-500` hit. Cutting #1's wealth often swings final placement more than squeezing an extra `+20%` on your own stack.
- **Last-seat advantage vs. Non-last-seat Turn 10 defense:**
  - Acting **last** gives an uncontested final move; saving a flexible `×2` or targeted `-300` swing card for the last turn lets you lock in an unanswerable finish.
  - Acting **first or second** on your final card means 1–2 rivals still act after you! If you already hold a commanding lead and deck counts show live `÷2` / `-500` / `-300` killers against your main stock, **do not sit 90%+ exposed in a single targetable stack**—simulate trimming part of your stack into untouchable cash (or splitting across 2 stocks) vs. absorbing opponent hits.
- **Deck-odds split-hunting & halver-dodging (Turn 9):** When `purchaseLimit: false`, opponents' current holdings matter far less than the **remaining unseen card pool** (`~10–20` cards), since every opponent can rotate 100% into whichever stock their final card pumps:
  - Count exact hypergeometric odds for **direct split cards** on stocks already at `$2,000+` (where every `+600`, `+1000`, and `×2` immediately triggers a split and pays **untouchable cash dividends**!) vs. **fixed `C` (`÷2`) / `E` (`-500`) killers**.
  - If your own pump stock faces heavy fixed `÷2` odds going into the final round, compare 100% all-in against a **50/50 split with cash** (higher floor if halved 1–2×, since cheap shares boost your Turn 10 flat-pump multiplier) or a **50/50 split with the highest split-odds / lowest fixed-killer stock** (highest championship ceiling by free-riding opponent splits).
- **Exact final-round enumeration:** Once `≤ 2–3` opponent cards remain, use `codemode` to exhaustively simulate all ordered opponent last-card deals under best-response play to compute exact `P(rank #1)`. Include partial-cash / 50-50 hedges alongside 100% all-in plans, and always apply Q4 ordering (resolve **all** dividends/splits before **any** crashes on a card).

---

## 7. Simulation Discipline

- Always compare 2–6 focused candidate lines with `simulate_turn` before committing a turn.
- **Never rank lines solely by 1-ply `viewerNetWorth`!** Score every candidate on:
  1. **Lead delta:** `myNetWorth - maxRivalNetWorth` (flag and penalize any line that gives a rival more dollars than you gain!).
  2. **Card-class preservation:** Don't spend a `×2` (`B`/`C`) card on Turns 1–4 for a tiny 1-ply edge over a `+600` (`D`/`E`) card.
  3. **Capital deployment (`purchaseLimit: true`):** Penalize lines that liquidate `15+` share stacks and leave large idle cash stranded behind the 10-share cap.
  4. **Inter-turn exposure:** Crash risk, bullseye exposure (`$2,000+` single-stock stack), and non-last-seat Turn 10 defense.
- Use the exact numbers returned by `simulate_turn` rather than mental arithmetic.

