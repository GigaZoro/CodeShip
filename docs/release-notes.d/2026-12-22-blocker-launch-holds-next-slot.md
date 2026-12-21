## 2026-12-22 — A refused Priority 1 launch gets the next free repository slot

- A launch with `capPriority: "blocker"` that a full repository cap or a full machine refuses now holds the next free slot in that repository. Ordinary work on this machine or a linked one leaves room for it. When a slot frees, the server wakes the waiting chat to retry. `orchestrator_capabilities` lists waiting launches under `capacity.slotReservations`. A place lapses after a day without a free slot.
