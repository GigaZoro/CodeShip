## 2026-12-22 — A refused Priority 1 launch gets the next free seat or slot

- A launch with `capPriority: "blocker"` that a full machine or a full repository cap refuses now keeps a place in line. It holds the next free machine seat, or the next slot where the repository cap applies, and ordinary work leaves room for it. When there is room, the server wakes the waiting chat to retry. `orchestrator_capabilities` lists waiting launches under `capacity.slotReservations`. A place lapses after a day without room.
