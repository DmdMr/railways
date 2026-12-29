"""Station-scoped SSE. Events invalidate authenticated reads, never carry row contents."""

import asyncio
import json
from dataclasses import dataclass, field
from time import monotonic

from fastapi.responses import StreamingResponse

from backend.app.auth import resolve_current_user
from backend.app.db.database import engine


@dataclass(eq=False)
class Peer:
    user: dict
    station: str
    editing: str | None
    wake: asyncio.Event = field(default_factory=asyncio.Event)
    dirty: bool = False
    reports_dirty: bool = False
    refs_dirty: bool = False

    def allowed(self, station):
        return self.user["role"] == "admin" or self.user.get("permissions", {}).get(
            "stations", {}
        ).get(station) in ("view", "edit")


peers = set()


remote = []


def set_remote(members):
    global remote
    if members == remote:
        return
    stations = {m[0] for m in members + remote}
    remote = members
    for station in stations:
        presence_changed(station)


def notify(stations):
    if engine.dialect.name != "postgresql":
        invalidate(stations)


def invalidate(stations):
    for peer in peers:
        if peer.station in stations:
            peer.dirty = True
        elif any(peer.allowed(st) for st in stations):
            peer.reports_dirty = True
        else:
            continue
        peer.wake.set()


def references_changed():
    for peer in peers:
        peer.refs_dirty = True
        peer.wake.set()


def presence_changed(station):
    for peer in peers:
        if peer.station == station:
            peer.wake.set()


def presence(peer):
    users = set()
    editors = []
    for other in peers:
        if other.station != peer.station:
            continue
        users.add(other.user["username"])
        if other is not peer and other.editing:
            editors.append({"id": other.editing, "name": other.user["username"]})
    for station, name, editing in remote:
        if station == peer.station:
            users.add(name)
            if editing:
                editors.append({"id": editing, "name": name})
    return {"users": sorted(users), "editors": editors}


def message(payload):
    return "data: " + json.dumps(payload, ensure_ascii=False) + "\n\n"


async def stream(peer, token):
    peers.add(peer)
    presence_changed(peer.station)
    deadline = monotonic() + 15
    try:
        yield "retry: 3000\n\n"
        while True:
            try:
                await asyncio.wait_for(peer.wake.wait(), max(0, deadline - monotonic()))
            except asyncio.TimeoutError:
                pass
            if (
                monotonic() >= deadline
                or peer.dirty
                or peer.refs_dirty
                or peer.reports_dirty
            ):
                current = await resolve_current_user(token)
                if not current or any(
                    current[k] != peer.user[k]
                    for k in ("id", "username", "permissions", "role")
                ):
                    yield message({"expired": True})
                    return
                deadline = monotonic() + 15
            peer.wake.clear()
            payload = presence(peer)
            payload.update(
                refresh=peer.dirty, analytics=peer.reports_dirty, refs=peer.refs_dirty
            )
            peer.dirty = peer.reports_dirty = peer.refs_dirty = False
            yield message(payload)
    finally:
        peers.discard(peer)
        presence_changed(peer.station)


def response(user, station, editing, token):
    return StreamingResponse(
        stream(Peer(user, station, editing), token),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no"},
    )
