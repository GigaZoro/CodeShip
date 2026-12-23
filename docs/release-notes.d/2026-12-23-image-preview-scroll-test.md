## 2026-12-23 — The image preview's scroll and zoom test no longer fails by chance

- The browser test for scrolling and zooming an image preview turned the wheel on an image that fits, then zoomed in at once. The browser still had a little of that scroll left and moved the zoomed image by a few pixels, so the test failed. It now checks that wheel last. The app did not change.
