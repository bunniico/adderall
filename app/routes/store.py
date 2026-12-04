"""The Store tab: rewards you buy with coins. See `economy.py`."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from .. import db, economy, modules

router = APIRouter(dependencies=[Depends(modules.require("economy"))])

MAX_PRICE = 1_000_000


class ItemCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    price: int = Field(ge=1, le=MAX_PRICE)


class ItemUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    price: int | None = Field(default=None, ge=1, le=MAX_PRICE)


def _missing() -> HTTPException:
    return HTTPException(404, "No such reward")


@router.get("/api/store")
def get_store():
    return economy.state()


@router.post("/api/store/items", status_code=201)
def create_item(body: ItemCreate):
    db.create_store_item(body.name.strip(), body.price)
    return economy.state()


@router.patch("/api/store/items/{item_id}")
def update_item(item_id: str, body: ItemUpdate):
    fields = {k: v for k, v in body.model_dump(exclude_unset=True).items()
              if v is not None}
    if "name" in fields:
        fields["name"] = fields["name"].strip()
    if db.update_store_item(item_id, fields) is None:
        raise _missing()
    return economy.state()


@router.delete("/api/store/items/{item_id}")
def delete_item(item_id: str):
    if not db.delete_store_item(item_id):
        raise _missing()
    return economy.state()


@router.post("/api/store/items/{item_id}/buy")
def buy_item(item_id: str):
    item = db.get_store_item(item_id)
    if item is None:
        raise _missing()
    if not db.spend_coins(item["price"]):
        raise HTTPException(
            400, f"That costs {item['price']} coins, and you have {db.get_coins()}")
    return economy.state()
