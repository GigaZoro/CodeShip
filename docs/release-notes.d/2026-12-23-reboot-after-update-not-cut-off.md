## 2026-12-23 — A Linux machine that needs a reboot gets it with the nightly update

- When the operating system asked for a reboot, the server that had just installed an automatic update could be replaced while it was still asking for that reboot. The request was cut off, the machine kept its old kernel, and T3.CodeShip waited about five minutes for a reboot that never came. The outgoing server now waits for the answer first, so the machine reboots, or T3.CodeShip starts at once when the reboot is left for another night.
