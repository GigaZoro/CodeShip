## 2026-12-24 — A relay client left by a crashed server is always stopped

- On Linux a process that has just started shows no command line for a moment. When T3.CodeShip recorded a relay client in that moment and then crashed, the next start did not recognize the client and left it running. T3.CodeShip now waits until the command line is there before it records the client.
- A desktop test had the same weakness and could stop an unrelated change from landing on a busy computer. It now waits until its helper programs run.
