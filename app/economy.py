"""Coins, paid out beside XP, and the Store they are spent in. See routes/store.py.

A finished task pays its XP and, alongside it, coins at `coin_ratio` coins per
XP. The ratio is 1.0 by default, so coins match XP one for one.
"""

from __future__ import annotations

from . import db


def coins_for(xp: int, ratio: float) -> int:
    """Coins for `xp` at `ratio`, rounded half up so 0.5 is a coin, not none."""
    return max(0, int(max(0, xp) * max(0.0, ratio) + 0.5))


def state() -> dict:
    """The Store as the page draws it: the balance and every reward in it."""
    return {"coins": db.get_coins(), "items": db.list_store_items()}
