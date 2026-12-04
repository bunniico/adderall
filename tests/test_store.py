"""Coins, paid out beside XP, and the Store they are spent in."""

import importlib

import pytest
from fastapi.testclient import TestClient


@pytest.fixture()
def main(monkeypatch, tmp_path):
    monkeypatch.setenv("ADDERALL_DB", str(tmp_path / "test.db"))
    for name in ("ADDERALL_RECUR_INTERVAL", "ADDERALL_ALARM_INTERVAL",
                 "ADDERALL_CLICKUP_INTERVAL", "ADDERALL_QUEUE_INTERVAL"):
        monkeypatch.setenv(name, "0")
    from app import db
    importlib.reload(db)
    from app import main
    importlib.reload(main)
    monkeypatch.setattr(main.ai, "annotate", lambda settings, tasks, **kw: {
        t["id"]: {"id": t["id"], "minutes": 30, "impact": 7, "effort": 3}
        for t in tasks})
    monkeypatch.setattr(main.ai, "extract_schedule",
                        lambda settings, title, now_local: {"has_deadline": False,
                                                            "has_repeat": False})
    return main


@pytest.fixture()
def client(main):
    return TestClient(main.app)


def add(client, title="task"):
    res = client.post("/api/tasks", json={"title": title})
    assert res.status_code == 201, res.text
    return next(t for t in res.json()["tasks"] if t["title"] == title)


def finish(client, title="task"):
    """Finish a task and hand back the XP it paid."""
    task = add(client, title)
    return client.post(f"/api/tasks/{task['id']}/complete", json={}).json()["xp"]["gained"]


def coins(client):
    return client.get("/api/store").json()["coins"]


def test_coins_for_rounds_half_up_and_never_goes_negative():
    from app import economy
    assert economy.coins_for(10, 1.0) == 10
    assert economy.coins_for(3, 0.5) == 2
    assert economy.coins_for(2, 0.5) == 1
    assert economy.coins_for(1, 0.4) == 0
    assert economy.coins_for(5, 0) == 0
    assert economy.coins_for(-4, 1.0) == 0


def test_a_finished_task_pays_coins_one_for_one_with_xp(client):
    gained = finish(client)
    assert gained > 0
    assert coins(client) == gained


def test_the_coin_ratio_scales_what_a_finish_pays(client):
    assert client.put("/api/settings", json={"coin_ratio": 0.5}).status_code == 200
    gained = finish(client)
    assert coins(client) == (gained + 1) // 2


def test_buying_spends_the_price_and_keeps_no_inventory(client):
    finish(client)
    balance = coins(client)
    item = client.post("/api/store/items", json={"name": "Film", "price": balance}).json()["items"][0]
    res = client.post(f"/api/store/items/{item['id']}/buy")
    assert res.status_code == 200, res.text
    assert res.json()["coins"] == 0
    assert [i["id"] for i in res.json()["items"]] == [item["id"]]


def test_buying_without_enough_coins_is_refused_and_takes_nothing(client):
    finish(client)
    balance = coins(client)
    item = client.post("/api/store/items", json={"name": "Yacht", "price": 999_999}).json()["items"][0]
    res = client.post(f"/api/store/items/{item['id']}/buy")
    assert res.status_code == 400
    assert str(balance) in res.json()["detail"]
    assert coins(client) == balance


def test_rewards_can_be_edited_and_deleted(client):
    item = client.post("/api/store/items", json={"name": "Cake", "price": 5}).json()["items"][0]
    edited = client.patch(f"/api/store/items/{item['id']}",
                          json={"name": "  Big cake  ", "price": 8}).json()["items"][0]
    assert edited == {"id": item["id"], "name": "Big cake", "price": 8}
    assert client.delete(f"/api/store/items/{item['id']}").json()["items"] == []
    assert client.delete(f"/api/store/items/{item['id']}").status_code == 404
    assert client.post(f"/api/store/items/{item['id']}/buy").status_code == 404


def test_a_price_must_be_a_whole_number_of_at_least_one(client):
    assert client.post("/api/store/items", json={"name": "Free", "price": 0}).status_code == 422
    assert client.post("/api/store/items", json={"name": "Half", "price": 1.5}).status_code == 422


def test_the_store_tab_layers_over_the_list_like_habits_does(client):
    assert client.post("/api/projects/store/activate").json()["store"] is True
    state = client.post("/api/projects/overview/activate").json()
    assert state["overview"] is True and state["store"] is False
    state = client.post("/api/projects/store/activate").json()
    assert state["store"] is True and state["overview"] is False


def test_coins_keep_coming_in_while_the_economy_module_is_off(client):
    client.put("/api/settings", json={"modules": {"economy": False}})
    gained = finish(client)
    client.put("/api/settings", json={"modules": {"economy": True}})
    assert coins(client) == gained


def test_the_store_tab_is_gone_while_the_economy_module_is_off(client):
    client.put("/api/settings", json={"modules": {"economy": False}})
    assert client.post("/api/projects/store/activate").status_code == 404
    client.put("/api/settings", json={"modules": {"economy": True}})
    state = client.post("/api/projects/store/activate").json()
    assert state["store"] is True
