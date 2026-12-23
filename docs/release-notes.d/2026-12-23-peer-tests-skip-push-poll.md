## 2026-12-23 — Tests of linked machines no longer time out on a busy computer

- Some tests of linked machines move their clock weeks ahead, and each of those weeks also ran a check that CodeShip makes every 15 seconds, up to 178,560 times. One test took about 80 seconds for that reason and failed on a busy computer, which stopped changes that had nothing to do with it. Those tests now leave that check out. CodeShip itself still makes it every 15 seconds.
